export interface VisibilityTarget {
  hidden: boolean | string;
  classList?: {
    toggle(token: string, force?: boolean): boolean;
  };
}

/** Sole visibility writer across `web/play/`: syncs both `[hidden]` and prod `.hidden` class. */
export function setShown(el: VisibilityTarget | null | undefined, shown: boolean): void {
  if (!el) return;
  el.hidden = !shown;
  el.classList?.toggle('hidden', !shown);
}
