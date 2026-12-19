// The @ grammar shared by every text field. `@name` is a resource (internal tag or external slug); `^@name` is a
// social mention, the only form a caption accepts, posted as `@name`. Either starts a tag only at the beginning of
// the text or after whitespace or one of ( , ; — an @ inside a word (an email, a URL) is neither.

/** Where a tag may start. */
export const TAG_START = /(?:^|[\s(,;])/;
const START = TAG_START.source;
/** A platform handle: letters, digits, underscores and dots. */
const HANDLE = "[A-Za-z0-9_.]*[A-Za-z0-9_]";

const plainAt = () => new RegExp(`(${START})@(?=${HANDLE})`, "g");
const caretAt = () => new RegExp(`(${START})\\^@(?=${HANDLE})`, "g");

/** Why a caption can't be saved, or null: a plain @name where a mention must be written ^@name. */
export function captionProblem(text: string): string | null {
  return plainAt().test(text) ? "write ^@name for a mention" : null;
}

/** The caption as a platform gets it: ^@name → @name. */
export function postedCaption(text: string): string {
  return text.replace(caretAt(), "$1@");
}

/** Plain @names written as ^@names (for captions the AI writes, and saved before ^@ existed). Running it twice changes nothing more. */
export function escapeMentions(text: string): string {
  return text.replace(plainAt(), "$1^@");
}

/** A caption's length as the platform counts it: each ^@ is one character, @. */
export function captionLength(text: string): number {
  return postedCaption(text).length;
}
