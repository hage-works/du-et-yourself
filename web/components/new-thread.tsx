"use client";

import { safeRandomUUID } from "@tanstack/react-db";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { useBots } from "../lib/bots.ts";
import { usualOf, useModels } from "../lib/models.ts";
import { send } from "../lib/replica.ts";
import { Composer } from "./composer.tsx";
import { ModelPicker } from "./model-picker.tsx";
import type { ModelChoice } from "@du-et-yourself/core/records";

export function NewThread() {
  const router = useRouter();
  const { bots } = useBots();
  const [chosen, setChosen] = useState<string | null>(null);
  const models = useModels();
  const [picked, setPicked] = useState<ModelChoice | null>(null);
  const botId = chosen ?? bots[0]?.id;
  const bot = bots.find(({ id }) => id === botId);
  const choice = picked ?? (bot ? usualOf(bot) : null);
  return (
    <section className="new-thread">
      <h1 id="new">新しい会話</h1>
      <fieldset className="bots">
        <legend>話す相手</legend>
        {bots.map((bot) => (
          <label key={bot.id}>
            <input type="radio" name="bot" checked={bot.id === botId} onChange={() => setChosen(bot.id)} />
            {bot.name}
          </label>
        ))}
      </fieldset>
      <Composer
        label="最初の指示"
        disabled={botId === undefined || choice === null}
        reader={bot && choice ? { bot: bot.name, placesFiles: bot.placesFiles, choice, models } : null}
        onSend={(text, files) => {
          const threadId = safeRandomUUID();
          send({ id: safeRandomUUID(), threadId, start: { botId: botId! }, text, files, choice: choice! });
          router.push(`/chat/${threadId}`);
        }}
      >
        {choice && <ModelPicker models={models} choice={choice} onChange={setPicked} />}
      </Composer>
    </section>
  );
}
