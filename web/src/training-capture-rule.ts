/** The saved state at checkpoint precedes that frame's input. Tags take effect delay frames later. */
//@ requires checkpoint >= 0 && delay >= 0
//@ ensures \result < checkpoint - delay
//@ ensures checkpoint >= delay + 1 ==> \result >= 0
export function trainingSealedTag(checkpoint: number, delay: number): number {
  return checkpoint - delay - 1;
}
