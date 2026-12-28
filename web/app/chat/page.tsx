import { Conversation } from "../../components/conversation.tsx";

/** /chat/会話ID はすべてこのページになる。どの会話かは、ブラウザが URL から読む。 */
export default function Page() {
  return <Conversation />;
}
