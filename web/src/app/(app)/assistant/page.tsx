import { redirect } from "next/navigation";

/** The reporting chat became the Talk page (voice, typing and the CMO's brief). */
export default function AssistantPage() {
  redirect("/talk");
}
