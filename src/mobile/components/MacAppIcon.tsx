import { AppWindow } from "lucide-react";

export function MacAppIcon({ icon, className }: { icon?: string | null; className: string }) {
  return icon
    ? <img alt="" draggable={false} loading="lazy" className={className} src={"data:image/png;base64," + icon} />
    : <AppWindow aria-hidden className={className} />;
}
