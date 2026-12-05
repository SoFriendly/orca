import { Bot, Terminal } from "lucide-react";
import claude from "@/assets/assistants/claudecode.png?inline";
import antigravity from "@/assets/assistants/antigravity.png?inline";
import codex from "@/assets/assistants/codex.png?inline";
import opencode from "@/assets/assistants/opencode.png?inline";

// UIKit sheet rows and web views can both display these bundled PNG data URLs.
export function assistantLogo(identity: string) {
  const key = identity.toLowerCase();
  if (/\bclaude\b/.test(key)) return claude;
  if (/\b(?:antigravity|agy)\b/.test(key)) return antigravity;
  if (/\bcodex\b/.test(key)) return codex;
  if (/\bopencode\b/.test(key)) return opencode;
}

export function AssistantIcon({ identity, className }: { identity: string; className: string }) {
  const logo = assistantLogo(identity);
  if (logo) return <img src={logo} alt="" draggable={false} className={className} />;
  const Fallback = !identity || /^shell$/i.test(identity) ? Terminal : Bot;
  return <Fallback aria-hidden className={className} />;
}
