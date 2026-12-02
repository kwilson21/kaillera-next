// The room can publish its grant before the local engine installs the save
// (specs/room_member_return.qnt, room_saved_seat_fixed).
type MatchReturnState = 'installing' | 'waitingForPlayers' | 'grantedBeforeInstall' | 'playing' | 'cancelled';

/** One return epoch shared by the page and its current netplay engine. */
export class MatchReturn {
  readonly matchId: string;
  readonly source: string;
  private readonly report: (ready: boolean) => void;
  private state: MatchReturnState = 'installing';
  private resolveReleased!: (playing: boolean) => void;
  readonly released: Promise<boolean>;

  constructor(matchId: string, source: string, report: (ready: boolean) => void) {
    this.matchId = matchId;
    this.source = source;
    this.report = report;
    this.released = new Promise<boolean>((resolve) => {
      this.resolveReleased = resolve;
    });
  }

  private isFinal(): boolean {
    return this.state === 'playing' || this.state === 'cancelled';
  }

  private transition(event: 'install' | 'grant' | 'restart' | 'cancel'): void {
    if (this.isFinal()) return;
    if (event === 'cancel') {
      this.state = 'cancelled';
      this.resolveReleased(false);
      return;
    }
    switch (this.state) {
      case 'installing':
        if (event === 'install') this.state = 'waitingForPlayers';
        else if (event === 'grant') this.state = 'grantedBeforeInstall';
        break;
      case 'waitingForPlayers':
        if (event === 'grant') {
          this.state = 'playing';
          this.resolveReleased(true);
        } else if (event === 'restart') {
          this.state = 'installing';
        }
        break;
      case 'grantedBeforeInstall':
        if (event === 'install') {
          this.state = 'playing';
          this.resolveReleased(true);
        }
        break;
    }
  }

  get needsInstall(): boolean {
    return this.state === 'installing' || this.state === 'grantedBeforeInstall';
  }

  get playing(): boolean {
    return this.state === 'playing';
  }

  startEngine(matchId: string): this | null {
    if (matchId !== this.matchId || this.isFinal()) return null;
    this.transition('restart');
    return this;
  }

  ready(): Promise<boolean> {
    if (this.needsInstall) {
      this.transition('install');
      if (this.state === 'waitingForPlayers') this.report(true);
    }
    return this.released;
  }

  fail(): boolean {
    if (this.isFinal()) return false;
    this.transition('cancel');
    this.report(false);
    return true;
  }

  finish(matchId: string, go: boolean): void {
    if (matchId === this.matchId) this.transition(go ? 'grant' : 'cancel');
  }
}
