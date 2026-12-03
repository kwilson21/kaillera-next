import type { TickAction } from '../netcode/rollback-types.ts';

export interface TimelinePoint {
  readonly frame: number;
  readonly action: TickAction;
  readonly rollbackDepth: number;
}

/**
 * Pure-ESM rollback timeline ring for /demo.html (replaces legacy IIFE rollback-timeline.js).
 */
export class RollbackTimelineBuffer {
  private readonly capacity: number;
  private readonly points: TimelinePoint[] = [];

  constructor(capacity = 300) {
    this.capacity = Math.max(16, capacity);
  }

  push(point: TimelinePoint): void {
    this.points.push(point);
    if (this.points.length > this.capacity) {
      this.points.shift();
    }
  }

  getPoints(): readonly TimelinePoint[] {
    return this.points;
  }

  clear(): void {
    this.points.length = 0;
  }
}
