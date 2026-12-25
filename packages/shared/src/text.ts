/** `1 bot`, `2 bots`: a count with its noun, for messages. */
export const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;
