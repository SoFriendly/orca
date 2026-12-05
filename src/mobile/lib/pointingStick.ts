import { create } from "zustand";

export const usePointerMode = create<{ active: boolean }>(() => ({
  active: false,
}));
export function setPointerMode(active: boolean) {
  usePointerMode.setState({ active });
}
