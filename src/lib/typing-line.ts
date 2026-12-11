// The words of the "writing" line above a group's message box. Pure (the width is asked through `fits`), so it is tested without a page.
//   1 person:  "Ann is writing"            2 or more: "Ann, Bob are writing"
// When the names do not fit the width of the message box, only how many: "5 people are writing". A single name that does not fit stays as it
// is (the page cuts it short with an ellipsis) since "1 person is writing" says less than the name does.
export function typingNames(names: string[]): string {
  if (names.length === 0) return '';
  return `${names.join(', ')} ${names.length === 1 ? 'is' : 'are'} writing`;
}

export function typingCount(n: number): string {
  return n === 1 ? '1 person is writing' : `${n} people are writing`;
}

export function typingLine(names: string[], fits: (text: string) => boolean): string {
  const full = typingNames(names);
  if (names.length <= 1 || fits(full)) return full;
  return typingCount(names.length);
}
