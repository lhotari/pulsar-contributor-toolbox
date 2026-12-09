// The pieces of pr-review-track's library the desk builds on: gh with retries and GraphQL partial-error recovery,
// review-thread replies and resolving, and the outgoing-text lints (pipeline mechanics, security disclosure).
const PRT = '../../../pr-review-track/scripts/lib';

export const { gh, ghJson, graphql, restRaw, parseBody } = await import(`${PRT}/gh.mjs`);
export const { replyToComment, resolveThread, describeApiError } = await import(`${PRT}/github.mjs`);
export const { securityHitsInTexts, toolingHitsInTexts } = await import(`${PRT}/submit.mjs`);
export const { parseDiff } = await import(`${PRT}/diff.mjs`);
