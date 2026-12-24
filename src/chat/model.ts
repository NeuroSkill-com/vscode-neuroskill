import type * as vscode from "vscode";

/**
 * What the app streams while it gets its model ready for a chat (it downloads
 * the weights if they are missing and loads them, by itself): `delta.phase`
 * `download` or `loading`.
 */
export type ServerPrep =
  | { phase: "download"; model: string; progress: number; done_mb: number; total_mb: number }
  | { phase: "loading"; model: string; elapsed_secs: number };

/** Where getting the model ready stands, with the time left, for the chat to show. */
export type ModelProgress =
  | { step: "download"; model: string; progress: number; doneMb: number; totalMb: number; etaSecs?: number }
  | { step: "load"; model: string; elapsedSecs: number; expectedSecs?: number };

const LOAD_SECS_KEY = "neuroskill.chat.lastLoadSecs";

/**
 * Turns the app's prep events into progress with an estimate: the time left
 * of a download from its rate over the last ~10 s, and of a load from how
 * long the last one took (remembered in `memento`).
 */
export class PrepClock {
  private _samples: { t: number; mb: number }[] = [];
  private _loadStart?: number;

  constructor(private readonly _memento?: vscode.Memento) {}

  update(p: ServerPrep): ModelProgress {
    if (p.phase === "download") {
      const now = Date.now();
      this._samples.push({ t: now, mb: p.done_mb });
      while (this._samples.length > 2 && now - this._samples[0].t > 10_000) this._samples.shift();
      const first = this._samples[0];
      const rate = this._samples.length > 1 ? (p.done_mb - first.mb) / ((now - first.t) / 1000) : 0; // MB/s
      const etaSecs = rate > 0.01 ? Math.round((p.total_mb - p.done_mb) / rate) : undefined;
      return { step: "download", model: p.model, progress: p.progress, doneMb: p.done_mb, totalMb: p.total_mb, etaSecs };
    }
    this._loadStart ??= Date.now();
    return { step: "load", model: p.model, elapsedSecs: p.elapsed_secs, expectedSecs: this._memento?.get<number>(LOAD_SECS_KEY) };
  }

  /** The model is answering: remember how long its load took, for next time. */
  loaded(): void {
    if (this._loadStart === undefined) return;
    const took = Math.round((Date.now() - this._loadStart) / 1000);
    this._loadStart = undefined;
    if (took > 0) void this._memento?.update(LOAD_SECS_KEY, took);
  }
}
