const time = new Intl.DateTimeFormat("ja-JP", { hour: "2-digit", minute: "2-digit" });
const dateTime = new Intl.DateTimeFormat("ja-JP", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });

/** 今日なら時刻だけ、ほかの日なら日付も付ける。 */
export function timeOf(at: number): string {
  const date = new Date(at);
  return (date.toDateString() === new Date().toDateString() ? time : dateTime).format(date);
}
