/**
 * Redis の中で一度に行う処理（Lua）。
 *
 * 会話ごとの状態は次のように移る。
 *   指示が届く     → inbox に足し、待ってもいなければ実行中でもない会話を ready に並べる
 *   Pod が取る     → ready から外し、fence を 1 進め、leases に期限を書く
 *   期限が切れる   → 別の Pod が同じタスクを取り直す（古い fence の Pod の書き込みは拒否する）
 *   終わる         → leases から外し、inbox に残りがあれば ready に並べ直す
 */

/**
 * 記録を書く関数。版の番号を付け、最新の値と、本体へ送る列（outbox）の両方に残す。
 * 画面に見せるものは、変化の列（changes）にも足す。列に入れるのは「どれが変わったか」だけで、中身は読む側が取りに行く。
 */
const WRITE_RECORDS = `
local function add_change(prefix, ...)
  redis.call('XADD', prefix .. 'changes', 'MAXLEN', '~', 10000, '*', ...)
end
local function thread_changed(prefix, thread)
  redis.call('HINCRBY', prefix .. 'lane:' .. thread, 'revision', 1)
  add_change(prefix, 'type', 'threads', 'id', thread)
  redis.call('PUBLISH', prefix .. 'changes', '')
end
local function add_to_index(prefix, r)
  for _, i in ipairs(r.index) do
    if i.score then redis.call('ZADD', prefix .. i.key, i.score, r.id) else redis.call('ZREM', prefix .. i.key, r.id) end
  end
end
local function mark_waiting(prefix, r)
  if r.table ~= 'approvals' then return end
  local lane = prefix .. 'lane:' .. r.thread
  if r.waitingUntil then
    redis.call('HSET', lane, 'waiting', r.id, 'waitingUntil', r.waitingUntil)
  elseif redis.call('HGET', lane, 'waiting') == r.id then
    redis.call('HDEL', lane, 'waiting', 'waitingUntil')
  end
end
local function enqueue(prefix, thread)
  local work = redis.call('HGET', prefix .. 'lane:' .. thread, 'queue') == 'work'
  redis.call('RPUSH', prefix .. (work and 'ready:work' or 'ready'), thread)
  redis.call('PUBLISH', prefix .. 'wake', '')
end
local function add_to_inbox(prefix, thread, message)
  local inbox = prefix .. 'inbox:' .. thread
  redis.call('RPUSH', inbox, message)
  if redis.call('LLEN', inbox) == 1 and not redis.call('ZSCORE', prefix .. 'leases', thread) then enqueue(prefix, thread) end
  thread_changed(prefix, thread)
end
local function write_records(prefix, now, records)
  for _, r in ipairs(records) do
    if r.queue then redis.call('HSET', prefix .. 'lane:' .. r.id, 'queue', r.queue) end
    local key = prefix .. 'rec:' .. r.table .. ':' .. r.id
    local version = redis.call('HINCRBY', key, 'version', 1)
    redis.call('HSET', key, 'at', now, 'json', r.json)
    add_to_index(prefix, r)
    redis.call('XADD', prefix .. 'outbox', '*', 'table', r.table, 'id', r.id, 'version', version, 'at', now, 'json', r.json)
    mark_waiting(prefix, r)
    if r.table == 'channels' then add_change(prefix, 'type', 'channels', 'id', r.id) end
    for _, route in ipairs(r.notify or {}) do redis.call('ZADD', prefix .. 'notices:' .. route, now + r.notifyAfter, r.table .. ':' .. r.id) end
    if r.table == 'messages' then add_change(prefix, 'type', 'messages', 'id', r.id) end
    -- 許可は、同じ ID の道具の一部として見せる。
    if r.table == 'task_steps' or r.table == 'approvals' then add_change(prefix, 'type', 'steps', 'id', r.id) end
  end
  -- 新しい会話とその指示を一緒に書くときも、会話の記録がそろってから並べる。
  for _, r in ipairs(records) do
    if r.deliver == 'inbox' then add_to_inbox(prefix, r.thread, r.id) end
    if r.deliver == 'notes' then
      redis.call('RPUSH', prefix .. 'notes:' .. r.thread, r.id)
      -- 司令役が長く答えていないチャンネルでは、新しいものだけを渡す。
      redis.call('LTRIM', prefix .. 'notes:' .. r.thread, -30, -1)
    end
  end
end
local function now_ms()
  local t = redis.call('TIME')
  return t[1] * 1000 + math.floor(t[2] / 1000)
end
`;

/**
 * ARGV: prefix, threadId, messageId, records, create（会話を作るなら 1）, 返事をする許可の ID（なければ空）, 変わっていないはずの記録（表:ID。なければ空）とその版
 * 同じ messageId の 2 回目は何もせず 0。会話を作るときに同じ ID の会話があれば -1。もう待っていない許可への返事か、その記録が変わっていれば -2。
 */
export const SUBMIT = `${WRITE_RECORDS}
local prefix, thread, message = ARGV[1], ARGV[2], ARGV[3]
if redis.call('EXISTS', prefix .. 'rec:messages:' .. message) == 1 then return 0 end
if ARGV[5] == '1' and redis.call('EXISTS', prefix .. 'rec:threads:' .. thread) == 1 then return -1 end
if ARGV[6] ~= '' then
  local approval = redis.call('HGET', prefix .. 'rec:approvals:' .. ARGV[6], 'json')
  if not approval or cjson.decode(approval).state ~= 'waiting' then return -2 end
end
if ARGV[7] ~= '' and redis.call('HGET', prefix .. 'rec:' .. ARGV[7], 'version') ~= ARGV[8] then return -2 end
write_records(prefix, now_ms(), cjson.decode(ARGV[4]))
add_to_inbox(prefix, thread, message)
return 1
`;

/** ARGV: prefix, records。どれか 1 つでも、同じ ID の記録がすでにあれば、何もせず 0。 */
export const CREATE = `${WRITE_RECORDS}
local prefix, records = ARGV[1], cjson.decode(ARGV[2])
for _, r in ipairs(records) do
  if redis.call('EXISTS', prefix .. 'rec:' .. r.table .. ':' .. r.id) == 1 then return 0 end
end
write_records(prefix, now_ms(), records)
for _, r in ipairs(records) do
  if r.table == 'threads' then thread_changed(prefix, r.id) end
end
redis.call('PUBLISH', prefix .. 'changes', '')
return 1
`;

/**
 * ARGV: prefix, leaseMs, newTaskId, work（チャンネルのスレッドも取るなら 1）, maxWork（同時に進めるスレッドの数の上限。0 なら決めない）
 * 戻り値: threadId, fence, taskId, attempt, stop, queue, 添えるメッセージの数, その ID..., 指示の ID...
 */
export const CLAIM = `${WRITE_RECORDS}
local prefix, now = ARGV[1], now_ms()
local leases = prefix .. 'leases'
local lane, task, attempt, messages, notes, thread
local function room_for_work()
  if ARGV[4] ~= '1' then return false end
  local count = 0
  for _, t in ipairs(redis.call('ZRANGE', leases, 0, -1)) do
    if redis.call('HGET', prefix .. 'lane:' .. t, 'queue') == 'work' then count = count + 1 end
  end
  return ARGV[5] == '0' or count < tonumber(ARGV[5])
end
for _, expired in ipairs(redis.call('ZRANGEBYSCORE', leases, '-inf', now, 'LIMIT', 0, 100)) do
  if ARGV[4] == '1' or redis.call('HGET', prefix .. 'lane:' .. expired, 'queue') ~= 'work' then thread = expired break end
end
if thread then
  lane = prefix .. 'lane:' .. thread
  task = redis.call('HGET', lane, 'task')
  attempt = redis.call('HINCRBY', lane, 'attempt', 1)
  messages = cjson.decode(redis.call('HGET', lane, 'messages'))
  notes = cjson.decode(redis.call('HGET', lane, 'notes') or '[]')
else
  thread = redis.call('LPOP', prefix .. 'ready') or (room_for_work() and redis.call('LPOP', prefix .. 'ready:work'))
  if not thread then return false end
  lane = prefix .. 'lane:' .. thread
  local inbox = prefix .. 'inbox:' .. thread
  messages = redis.call('LRANGE', inbox, 0, -1)
  if #messages == 0 then return {thread} end
  notes = redis.call('LRANGE', prefix .. 'notes:' .. thread, 0, -1)
  redis.call('DEL', inbox, prefix .. 'notes:' .. thread)
  task, attempt = ARGV[3], 1
  redis.call('HDEL', lane, 'stop')
  redis.call('HSET', lane, 'task', task, 'attempt', 1, 'messages', cjson.encode(messages), 'notes', cjson.encode(notes))
end
local fence = redis.call('HINCRBY', lane, 'fence', 1)
redis.call('ZADD', leases, now + ARGV[2], thread)
redis.call('DEL', prefix .. 'draft:' .. thread)
thread_changed(prefix, thread)
local result = {thread, fence, task, attempt, redis.call('HGET', lane, 'stop') or '', redis.call('HGET', lane, 'queue') or '', #notes}
for _, m in ipairs(notes) do result[#result + 1] = m end
for _, m in ipairs(messages) do result[#result + 1] = m end
return result
`;

/** 自分の番がまだ続いているかを確かめる。 */
const CHECK_FENCE = `
local prefix, thread, fence = ARGV[1], ARGV[2], ARGV[3]
local lane, leases = prefix .. 'lane:' .. thread, prefix .. 'leases'
if redis.call('HGET', lane, 'fence') ~= fence or not redis.call('ZSCORE', leases, thread) then return 'lost' end
`;

/** ARGV: prefix, threadId, fence, leaseMs */
export const RENEW = `${WRITE_RECORDS}${CHECK_FENCE}
redis.call('ZADD', leases, now_ms() + ARGV[4], thread)
if redis.call('HGET', lane, 'stop') then return 'stop' end
return 'ok'
`;

/** ARGV: prefix, threadId, fence, records */
export const WRITE_FENCED = `${WRITE_RECORDS}${CHECK_FENCE}
write_records(prefix, now_ms(), cjson.decode(ARGV[4]))
redis.call('PUBLISH', prefix .. 'changes', '')
return 'ok'
`;

/** ARGV: prefix, threadId, fence, messageId...。並んでいる指示の先頭がこの並びのままなら、いまの回の指示に移す。変わっていれば 'changed'。 */
export const TAKE = `${WRITE_RECORDS}${CHECK_FENCE}
local inbox = prefix .. 'inbox:' .. thread
local count = #ARGV - 3
local head = redis.call('LRANGE', inbox, 0, count - 1)
for i = 1, count do if head[i] ~= ARGV[3 + i] then return 'changed' end end
redis.call('LTRIM', inbox, count, -1)
local messages = cjson.decode(redis.call('HGET', lane, 'messages'))
for _, m in ipairs(head) do messages[#messages + 1] = m end
redis.call('HSET', lane, 'messages', cjson.encode(messages))
return 'ok'
`;

/** ARGV: prefix, threadId, fence, records, unheard（添えたメッセージを、次の回に回すなら 1） */
export const FINISH = `${WRITE_RECORDS}${CHECK_FENCE}
write_records(prefix, now_ms(), cjson.decode(ARGV[4]))
if ARGV[5] == '1' then
  local notes = cjson.decode(redis.call('HGET', lane, 'notes') or '[]')
  for i = #notes, 1, -1 do redis.call('LPUSH', prefix .. 'notes:' .. thread, notes[i]) end
end
redis.call('HDEL', lane, 'task', 'attempt', 'messages', 'notes', 'stop')
redis.call('ZREM', leases, thread)
redis.call('DEL', prefix .. 'draft:' .. thread)
if redis.call('LLEN', prefix .. 'inbox:' .. thread) > 0 then enqueue(prefix, thread) end
thread_changed(prefix, thread)
return 'ok'
`;

/** ARGV: prefix, records */
export const WRITE = `${WRITE_RECORDS}
write_records(ARGV[1], now_ms(), cjson.decode(ARGV[2]))
redis.call('PUBLISH', ARGV[1] .. 'changes', '')
return 1
`;

/** ARGV: prefix, 変わっていないはずの記録（表:ID）, その版, records。変わっていれば、何もせず 0。 */
export const WRITE_IF = `${WRITE_RECORDS}
local prefix = ARGV[1]
if redis.call('HGET', prefix .. 'rec:' .. ARGV[2], 'version') ~= ARGV[3] then return 0 end
write_records(prefix, now_ms(), cjson.decode(ARGV[4]))
redis.call('PUBLISH', prefix .. 'changes', '')
return 1
`;

/** ARGV: prefix, 表, 次に取れるまでの時間（ミリ秒）。時刻の来たものを 1 つ取る。取った Pod が落ちても、その時間の後に、また取れる。 */
export const TAKE_DUE = `${WRITE_RECORDS}
local key, now = ARGV[1] .. 'due:' .. ARGV[2], now_ms()
local id = redis.call('ZRANGEBYSCORE', key, '-inf', now, 'LIMIT', 0, 1)[1]
if not id then return false end
redis.call('ZADD', key, now + ARGV[3], id)
local record = redis.call('HMGET', ARGV[1] .. 'rec:' .. ARGV[2] .. ':' .. id, 'version', 'json')
return {id, record[1], record[2]}
`;

/** ARGV: prefix, 知らせる道の名前, 次に取れるまでの時間（ミリ秒）, 数。時刻の来た知らせを取る。届けた後に外さなければ、その時間の後に、また取れる。 */
export const TAKE_NOTICES = `${WRITE_RECORDS}
local key, now = ARGV[1] .. 'notices:' .. ARGV[2], now_ms()
local taken = redis.call('ZRANGEBYSCORE', key, '-inf', now, 'LIMIT', 0, ARGV[4])
for _, notice in ipairs(taken) do redis.call('ZADD', key, now + ARGV[3], notice) end
return taken
`;

/** ARGV: prefix, threadId, fence, 文字, 答えの中での位置。答えの途中経過を足す。 */
export const APPEND_DRAFT = `${WRITE_RECORDS}${CHECK_FENCE}
redis.call('APPEND', prefix .. 'draft:' .. thread, ARGV[4])
local task, attempt = unpack(redis.call('HMGET', lane, 'task', 'attempt'))
add_change(prefix, 'type', 'text', 'thread', thread, 'task', task, 'attempt', attempt, 'offset', ARGV[5], 'text', ARGV[4])
redis.call('PUBLISH', prefix .. 'changes', '')
return 'ok'
`;

/** ARGV: prefix, threadId...。戻り値は会話ごとに id, 記録の JSON, 状態, 変わった回数, 許可を待つ期限（なければ空）。 */
export const VIEW_THREADS = `
local prefix, result = ARGV[1], {}
for i = 2, #ARGV do
  local thread = ARGV[i]
  local json = redis.call('HGET', prefix .. 'rec:threads:' .. thread, 'json')
  if json then
    local state = 'idle'
    if redis.call('ZSCORE', prefix .. 'leases', thread) then
      state = redis.call('HGET', prefix .. 'lane:' .. thread, 'stop') and 'stopping' or 'running'
    elseif redis.call('LLEN', prefix .. 'inbox:' .. thread) > 0 then
      state = 'queued'
    end
    result[#result + 1] = {thread, json, state, redis.call('HGET', prefix .. 'lane:' .. thread, 'revision') or '0',
      redis.call('HGET', prefix .. 'lane:' .. thread, 'waitingUntil') or ''}
  end
end
return result
`;

/** ARGV: prefix, threadId...。戻り値は、答えている途中の会話ごとに id, タスクの ID, 何度目か, ここまでの文字。 */
export const VIEW_DRAFTS = `
local prefix, result = ARGV[1], {}
for i = 2, #ARGV do
  local text = redis.call('GET', prefix .. 'draft:' .. ARGV[i])
  if text then
    local lane = redis.call('HMGET', prefix .. 'lane:' .. ARGV[i], 'task', 'attempt')
    result[#result + 1] = {ARGV[i], lane[1], lane[2], text}
  end
end
return result
`;

/** ARGV: prefix, threadId。待っている指示を取り消し、実行中なら止める印を付ける。戻り値は、止めるものがあれば 1、続けて取り消した指示の ID。 */
export const STOP = `${WRITE_RECORDS}
local prefix, thread = ARGV[1], ARGV[2]
local inbox = redis.call('LRANGE', prefix .. 'inbox:' .. thread, 0, -1)
local stopped = redis.call('DEL', prefix .. 'inbox:' .. thread)
redis.call('LREM', prefix .. 'ready', 0, thread)
redis.call('LREM', prefix .. 'ready:work', 0, thread)
if redis.call('ZSCORE', prefix .. 'leases', thread) then
  redis.call('HSET', prefix .. 'lane:' .. thread, 'stop', '1')
  redis.call('PUBLISH', prefix .. 'stop', thread)
  stopped = 1
end
thread_changed(prefix, thread)
return {stopped, unpack(inbox)}
`;

/** ARGV: runs のキー, 上限。上限に達していれば 0。 */
export const RESERVE_RUN = `
if tonumber(redis.call('GET', ARGV[1]) or '0') >= tonumber(ARGV[2]) then return 0 end
redis.call('INCR', ARGV[1])
redis.call('EXPIRE', ARGV[1], 172800)
return 1
`;

/** ARGV: prefix, owner, leaseMs。本体へ書き出す Pod を 1 つに決める。 */
export const LEAD = `
local key = ARGV[1] .. 'outbox:lease'
local owner = redis.call('GET', key)
if owner and owner ~= ARGV[2] then return 0 end
redis.call('SET', key, ARGV[2], 'PX', ARGV[3])
return 1
`;

/** ARGV: prefix, owner, 列の ID...。書き出す Pod でなくなっていたら消さない。 */
export const ACK_OUTBOX = `
if redis.call('GET', ARGV[1] .. 'outbox:lease') ~= ARGV[2] then return 0 end
for i = 3, #ARGV do redis.call('XDEL', ARGV[1] .. 'outbox', ARGV[i]) end
return 1
`;

/** ARGV: prefix, 記録（版と時刻を含む）。本体から読み戻す。列には足さない。新しい版は上書きしない。 */
export const RESTORE = `${WRITE_RECORDS}
local prefix = ARGV[1]
for _, r in ipairs(cjson.decode(ARGV[2])) do
  local key = prefix .. 'rec:' .. r.table .. ':' .. r.id
  if tonumber(redis.call('HGET', key, 'version') or '0') < r.version then
    redis.call('HSET', key, 'version', r.version, 'at', r.at, 'json', r.json)
    add_to_index(prefix, r)
    if r.queue then redis.call('HSET', prefix .. 'lane:' .. r.id, 'queue', r.queue) end
    mark_waiting(prefix, r)
  end
end
return 1
`;

/** ARGV: 列のキー, 見た uuid のキー, 期限（秒）, uuid と JSON の組... */
export const APPEND_SESSION = `
for i = 4, #ARGV, 2 do
  if ARGV[i] == '' or redis.call('SADD', ARGV[2], ARGV[i]) == 1 then redis.call('RPUSH', ARGV[1], ARGV[i + 1]) end
end
redis.call('EXPIRE', ARGV[1], ARGV[3])
redis.call('EXPIRE', ARGV[2], ARGV[3])
return 1
`;
