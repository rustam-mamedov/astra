/**
 * Text with ranges ("Mon–Fri", "22:00–02:00") that never break at their dash: a narrow column wraps between words
 * instead, so a window never reads "22:00–" / "02:00"; the trailing " · New York" stays whole too.
 */
export function RangeText({ children }: { children: string }) {
  return (
    <>
      {children.split(/(\S*–\S*| · [^·]+$)/).map((part, i) =>
        i % 2 ? (
          <span key={i} className="whitespace-nowrap">
            {part}
          </span>
        ) : (
          part
        ),
      )}
    </>
  );
}
