// Count the complete, untrimmed delivery in UTF-16 code units.
export const MAX_MESSAGE = 20_000;
export const messageTooLong = (content: string): boolean => content.length > MAX_MESSAGE;
