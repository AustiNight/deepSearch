// Singular or plural noun for a count shown to the user: "1 search", "2 searches", "0 searches".

/** The noun in the right number for `count` ("search" for 1, otherwise "searches"). */
export const plural = (count: unknown, singular: string, pluralForm?: string) =>
  Number(count) === 1 ? singular : pluralForm ?? (/(s|x|ch|sh)$/.test(singular) ? `${singular}es` : `${singular}s`);

/** Count and noun together: countOf(1, "search") = "1 search". */
export const countOf = (count: number, singular: string, pluralForm?: string) => `${count} ${plural(count, singular, pluralForm)}`;
