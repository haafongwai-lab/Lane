/**
 * Model-level failover: when a model's own work allowance is used up, the
 * request goes on to another model of the same provider — the policy.
 *
 * magpie's routing groups are the model here: a request goes to the model
 * asked for, and at the caps "goes on to the fallbacks (none set, so it is
 * answered 429)", after "the other accounts, groups and fallbacks". Lane has
 * no groups to configure, so the group is what the user already chose — the
 * models they added on the 模型 page — narrowed to the provider that was
 * refused: "you can switch to the other models" means the vendor's own.
 *
 * magpie tries the other accounts first and the fallbacks after. Lane's
 * account failover (relay.js, failover.js) does the same, and this picks a
 * fallback model only once that has no account left to offer.
 *
 * A quota refusal never billed the attempt, so moving the request costs
 * nothing that was not going to be spent — the same reasoning that lets the
 * account failover switch. What is new is that the fallback model may be a
 * paid one where the refused model was free; the allowlist is the user's
 * answer to which models may serve, and the switch is on a setting
 * (`modelFallback`, default on) for anyone who would rather see the 429.
 */

import { nearestEffort } from "./aliases.js";

/**
 * The models a refused request may go on to, best first, or nothing.
 *
 * A candidate is:
 *   - from the refused model's provider (`owned_by`): another provider is
 *     another subscription and another bill, not what "the other models"
 *     meant;
 *   - another model: the same model on another account is the account
 *     failover's job, and it has already had its turn;
 *   - able to take the request as it stands: a window the prompt fits in
 *     when the catalogue knows the window, and image input when the prompt
 *     carries one;
 *   - listed in the catalogue's own order, which is the order the 模型 page
 *     shows and the user picked from, with the refused account's models
 *     first — the charge stays with the payer the user routed to.
 *
 * Which account serves a candidate, and whether that account's copy of it is
 * cooling from a refusal of its own, is the caller's: both need the router.
 *
 * @param models - the served catalogue (the allowlist applied).
 * @param provider - the refused model's provider.
 * @param refusedModel - the catalogue row that was refused.
 * @param accountId - the account that was refused.
 * @param promptTokens - the request's prompt as Lane estimates it.
 * @param image - whether the request carries an image.
 * @returns candidate rows, best first.
 */
export function fallbackCandidates({ models = [], provider = "", refusedModel, accountId = "", promptTokens = 0, image = false }) {
  const refused = String(refusedModel?.bareId ?? refusedModel?.id ?? "");
  const sameAccount = (row) => row.ownerAccountId === accountId
    || (row.sharedWith || []).some((entry) => entry.ownerAccountId === accountId);
  return models
    .filter((row) => row && row.id !== refusedModel?.id)
    .filter((row) => String(row.bareId ?? row.id) !== refused)
    .filter((row) => providerOf(row) === provider)
    .filter((row) => !image || Boolean(row.image))
    .filter((row) => !(Number(row.context) > 0 && promptTokens > Number(row.context)))
    .sort((a, b) => Number(sameAccount(b)) - Number(sameAccount(a)));
}

function providerOf(model) {
  return String(model?.owned_by || model?.provider || "workbuddy");
}

/**
 * Whether a chat-shaped request carries an image, in either part spelling:
 * the OpenAI `image_url` part and the Anthropic `image` part that reached the
 * OpenAI shape through the converters.
 */
export function wantsImage(chat) {
  const messages = Array.isArray(chat?.messages) ? chat.messages : [];
  return messages.some((message) => Array.isArray(message?.content)
    && message.content.some((part) => part?.type === "image_url" || part?.type === "image"));
}

/**
 * A request body retargeted at a model with other thinking levels.
 *
 * The effort the client named is kept when the fallback takes it, and fitted
 * to the nearest level it does take otherwise (`nearestEffort`), as the
 * Anthropic path fits the level it is given. A model with no levels is not a
 * thinking one, and the effort is dropped: sent as it came, WorkBuddy passes
 * it on, and the vendor refuses a level the model has no variant for.
 *
 * @param body - the chat-shaped body as it was about to be sent.
 * @param efforts - the fallback model's levels, as the catalogue lists them.
 * @returns a new body with the same request and a fitting effort.
 */
export function fitFallbackBody(body, efforts) {
  const next = { ...body };
  if (next.reasoning_effort === undefined) return next;
  if (Array.isArray(efforts) && efforts.length) {
    next.reasoning_effort = nearestEffort(next.reasoning_effort, efforts);
  } else {
    delete next.reasoning_effort;
  }
  return next;
}
