import * as Effect from "effect/Effect"
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder"
import { segmentFromText } from "../domain/assistant.ts"
import { bulkByFilter, getBulkJob } from "../domain/contactBulk.ts"
import { filterCondition } from "../domain/contactFilters.ts"
import {
  type ContactConflict,
  ContactInvalid,
  type ContactNotFound,
  contactTimeline,
  createContact,
  deleteContacts,
  eraseContact,
  exportContact,
  getContact,
  listContactFields,
  listContacts,
  updateContact,
  updateContactField,
} from "../domain/contacts.ts"
import {
  createForm,
  type FormInvalid,
  type FormNotFound,
  formPage,
  formStats,
  getForm,
  listForms,
  updateForm,
} from "../domain/forms.ts"
import type { SendRequestInvalid } from "../domain/outbox.ts"
import {
  createSegment,
  deleteSegment,
  getSegment,
  listSegments,
  previewSegment,
  type SegmentInUse,
  type SegmentInvalid,
  type SegmentNotFound,
  updateSegment,
} from "../domain/segments.ts"
import { bulkContacts, subscribe, unsubscribe } from "../domain/subscriptions.ts"
import {
  createTopic,
  getTopic,
  listTopics,
  type TopicInvalid,
  type TopicNotFound,
  topicStats,
  updateTopic,
} from "../domain/topics.ts"
import { unsubscribeToken, unsubscribeUrl } from "../domain/unsubscribe.ts"
import { embedSnippet, iframeSnippet } from "../forms/page.ts"
import { AssistantRefused, Conflict, InvalidRequest, MailApi, NotFound } from "./Api.ts"
import { appContext, provideTo, requireScope } from "./handlers.ts"
import { originOf } from "./mailHandlers.ts"

type Faults = {
  readonly _tag:
    | "DatabaseError"
    | "BlobStoreError"
    | "ConsentKeyMissing"
    | "SenderError"
    | "TemplateMissing"
    | "TrackingKeyMissing"
}

/** Each audience error to its HTTP error; distributive, so a handler lists only what it can return. */
type AudienceHttp<E> = E extends ContactNotFound | TopicNotFound | FormNotFound | SegmentNotFound
  ? NotFound
  : E extends
        | ContactInvalid
        | TopicInvalid
        | FormInvalid
        | SegmentInvalid
        | SendRequestInvalid
        | { readonly _tag: "InvalidMessage" }
    ? InvalidRequest
    : E extends ContactConflict | SegmentInUse
      ? Conflict
      : E extends Faults
        ? never
        : E

const FAULTS = new Set([
  "TrackingKeyMissing",
  "DatabaseError",
  "BlobStoreError",
  "ConsentKeyMissing",
  "SenderError",
  "TemplateMissing",
])
const tagOf = (e: unknown) => (typeof e === "object" && e !== null && "_tag" in e ? String(e._tag) : "")

/**
 * Not found is 404, bad input 400, a duplicate 409. Storage failures, a missing signing key and a
 * sender fault are the operator's to fix, so they surface as 500s rather than as the caller's error.
 */
export const audienceErrors = <A, E, R>(self: Effect.Effect<A, E, R>) =>
  self.pipe(
    Effect.catchIf((e): e is E => FAULTS.has(tagOf(e)), Effect.die),
    Effect.mapError((e) => {
      const err = e as { _tag: string; id?: string; field?: string; message?: string }
      switch (err._tag) {
        case "ContactNotFound":
          return new NotFound({ message: `Contact ${err.id} not found.` })
        case "TopicNotFound":
          return new NotFound({ message: `Topic ${err.id} not found.` })
        case "FormNotFound":
          return new NotFound({ message: `Form ${err.id} not found.` })
        case "SegmentNotFound":
          return new NotFound({ message: `Segment ${err.id} not found.` })
        case "ContactInvalid":
        case "TopicInvalid":
        case "FormInvalid":
        case "SegmentInvalid":
        case "SendRequestInvalid":
        case "InvalidMessage":
          return new InvalidRequest({
            field: err.field ?? "request",
            message: err.message ?? "Invalid request.",
          })
        case "ContactConflict":
          return new Conflict({ message: err.message ?? "Conflict." })
        case "SegmentInUse":
          return new Conflict({ message: err.message ?? "Conflict.", reason: "in-use" })
        default:
          return e
      }
    }),
  ) as unknown as Effect.Effect<A, AudienceHttp<E>, R>

export const ContactsHandlers = HttpApiBuilder.group(
  MailApi,
  "contacts",
  Effect.fn(function* (handlers) {
    const p = provideTo(yield* appContext)
    return handlers.handleAll({
      list: p(({ query }) =>
        requireScope("read", "contacts.read").pipe(
          Effect.andThen(filterCondition(query)),
          Effect.flatMap((extra) => listContacts(query, extra)),
          audienceErrors,
        ),
      ),
      create: p(({ payload }) =>
        requireScope("admin", "contacts.write").pipe(
          Effect.flatMap((caller) => createContact(payload, caller.keyId)),
          audienceErrors,
        ),
      ),
      get: p(({ params }) =>
        requireScope("read", "contacts.read").pipe(Effect.andThen(getContact(params.id)), audienceErrors),
      ),
      update: p(({ params, payload }) =>
        requireScope("admin", "contacts.write").pipe(
          Effect.flatMap((caller) => updateContact(params.id, payload, caller.keyId)),
          audienceErrors,
        ),
      ),
      remove: p(({ params }) =>
        requireScope("admin", "contacts.write").pipe(
          Effect.flatMap((caller) => deleteContacts([params.id], caller.keyId)),
          Effect.flatMap((n) =>
            n === 0
              ? Effect.fail(new NotFound({ message: `Contact ${params.id} not found.` }))
              : Effect.succeed({ id: params.id, deleted: true }),
          ),
          audienceErrors,
        ),
      ),
      timeline: p(({ params, query }) =>
        requireScope("read", "contacts.read").pipe(
          Effect.flatMap((caller) => contactTimeline(params.id, query, caller)),
          audienceErrors,
        ),
      ),
      setTopic: p(({ params, payload, request }) =>
        Effect.gen(function* () {
          yield* requireScope("admin", "contacts.write")
          const result =
            payload.state === "subscribed"
              ? yield* subscribe(params.id, params.topicId, {
                  confirmed: payload.confirmed,
                  source: "api",
                  origin: originOf(request),
                })
              : { ...(yield* unsubscribe(params.id, params.topicId, "api")), confirmationSent: false }
          const contact = yield* getContact(params.id)
          return { contact, state: result.state, confirmationSent: result.confirmationSent }
        }).pipe(audienceErrors),
      ),
      bulk: p(({ payload, request }) =>
        Effect.gen(function* () {
          const caller = yield* requireScope("admin", "contacts.write")
          if (payload.ids && payload.filter)
            return yield* new ContactInvalid({ field: "ids", message: "Give ids or a filter, not both." })
          if (payload.filter)
            return yield* bulkByFilter(payload.filter, payload.action, caller.keyId, originOf(request))
          if (!payload.ids)
            return yield* new ContactInvalid({
              field: "ids",
              message: "Give the contacts' ids, or a filter.",
            })
          const result = yield* bulkContacts(payload.ids, payload.action, caller.keyId, originOf(request))
          return { mode: "sync" as const, ...result }
        }).pipe(audienceErrors),
      ),
      bulkJob: p(({ params }) =>
        requireScope("read", "contacts.read").pipe(Effect.andThen(getBulkJob(params.id)), audienceErrors),
      ),
      fields: p(() =>
        requireScope("read", "contacts.read").pipe(Effect.andThen(listContactFields()), audienceErrors),
      ),
      updateField: p(({ params, payload }) =>
        requireScope("admin", "contacts.write").pipe(
          Effect.flatMap((caller) => updateContactField(params.key, payload, caller.keyId)),
          audienceErrors,
        ),
      ),
      export: p(({ params }) =>
        requireScope("admin", "contacts.write").pipe(
          Effect.andThen(exportContact(params.id)),
          audienceErrors,
        ),
      ),
      preferencesLink: p(({ params, query, request }) =>
        Effect.gen(function* () {
          yield* requireScope("admin", "contacts.write")
          yield* getContact(params.id)
          const token = yield* unsubscribeToken({
            contactId: params.id,
            topicId: query.topicId ?? null,
            campaignId: null,
          })
          return { url: unsubscribeUrl(originOf(request) ?? "", token) }
        }).pipe(audienceErrors),
      ),
      erase: p(({ params }) =>
        requireScope("admin", "contacts.erase").pipe(
          Effect.flatMap((caller) => eraseContact(params.id, caller.keyId)),
          audienceErrors,
        ),
      ),
    })
  }),
)

export const TopicsHandlers = HttpApiBuilder.group(
  MailApi,
  "topics",
  Effect.fn(function* (handlers) {
    const p = provideTo(yield* appContext)
    return handlers.handleAll({
      stats: p(({ query }) =>
        requireScope("read", "contacts.read").pipe(
          Effect.andThen(topicStats(query.range ?? "30d")),
          audienceErrors,
        ),
      ),
      list: p(() =>
        requireScope("read", "contacts.read").pipe(
          Effect.andThen(listTopics()),
          Effect.map((topics) => ({ topics })),
          audienceErrors,
        ),
      ),
      create: p(({ payload }) =>
        requireScope("admin", "contacts.write").pipe(
          Effect.flatMap((caller) => createTopic(payload, caller.keyId)),
          audienceErrors,
        ),
      ),
      get: p(({ params }) =>
        requireScope("read", "contacts.read").pipe(Effect.andThen(getTopic(params.id)), audienceErrors),
      ),
      update: p(({ params, payload }) =>
        requireScope("admin", "contacts.write").pipe(
          Effect.flatMap((caller) => updateTopic(params.id, payload, caller.keyId)),
          audienceErrors,
        ),
      ),
    })
  }),
)

export const FormsHandlers = HttpApiBuilder.group(
  MailApi,
  "forms",
  Effect.fn(function* (handlers) {
    const p = provideTo(yield* appContext)
    return handlers.handleAll({
      list: p(() =>
        requireScope("read", "contacts.read").pipe(
          Effect.andThen(listForms()),
          Effect.map((forms) => ({ forms })),
          audienceErrors,
        ),
      ),
      create: p(({ payload }) =>
        requireScope("admin", "contacts.write").pipe(
          Effect.flatMap((caller) => createForm(payload, caller.keyId)),
          audienceErrors,
        ),
      ),
      get: p(({ params }) =>
        requireScope("read", "contacts.read").pipe(Effect.andThen(getForm(params.id)), audienceErrors),
      ),
      embed: p(({ params, request }) =>
        Effect.gen(function* () {
          yield* requireScope("read", "contacts.read")
          const form = yield* getForm(params.id)
          // The live topics, for a form whose visitors pick them; an archived form has none.
          const page = yield* formPage(params.id).pipe(
            Effect.catchTag("FormNotFound", () => Effect.succeed(null)),
          )
          const origin = originOf(request) ?? ""
          return {
            pageUrl: `${origin}/f/${encodeURIComponent(form.id)}`,
            html: embedSnippet({ form, origin, topics: page?.topics ?? [] }),
            iframe: iframeSnippet({ form, origin }),
          }
        }).pipe(audienceErrors),
      ),
      stats: p(({ params, query }) =>
        requireScope("read", "contacts.read").pipe(
          Effect.andThen(formStats(params.id, query.range ?? "30d")),
          audienceErrors,
        ),
      ),
      update: p(({ params, payload }) =>
        requireScope("admin", "contacts.write").pipe(
          Effect.flatMap((caller) => updateForm(params.id, payload, caller.keyId)),
          audienceErrors,
        ),
      ),
    })
  }),
)

export const SegmentsHandlers = HttpApiBuilder.group(
  MailApi,
  "segments",
  Effect.fn(function* (handlers) {
    const p = provideTo(yield* appContext)
    return handlers.handleAll({
      list: p(() =>
        requireScope("read", "contacts.read").pipe(
          Effect.andThen(listSegments()),
          Effect.map((segments) => ({ segments })),
          audienceErrors,
        ),
      ),
      fromText: p(({ payload }) =>
        requireScope("read", "contacts.read").pipe(
          Effect.andThen(segmentFromText(payload.text)),
          Effect.catchTag(
            "AssistantUnavailable",
            (e: {
              readonly reason: "off" | "disabled" | "cap" | "no_answer" | "invalid"
              readonly message: string
            }) => Effect.fail(new AssistantRefused({ reason: e.reason, message: e.message })),
          ),
          Effect.catchTag("DatabaseError", Effect.die),
        ),
      ),
      preview: p(({ payload }) =>
        requireScope("read", "contacts.read").pipe(
          Effect.andThen(previewSegment(payload.filter)),
          audienceErrors,
        ),
      ),
      create: p(({ payload }) =>
        requireScope("admin", "contacts.write").pipe(
          Effect.flatMap((caller) => createSegment(payload, caller.keyId)),
          audienceErrors,
        ),
      ),
      get: p(({ params }) =>
        requireScope("read", "contacts.read").pipe(Effect.andThen(getSegment(params.id)), audienceErrors),
      ),
      update: p(({ params, payload }) =>
        requireScope("admin", "contacts.write").pipe(
          Effect.flatMap((caller) => updateSegment(params.id, payload, caller.keyId)),
          audienceErrors,
        ),
      ),
      remove: p(({ params }) =>
        requireScope("admin", "contacts.write").pipe(
          Effect.flatMap((caller) => deleteSegment(params.id, caller.keyId)),
          audienceErrors,
        ),
      ),
    })
  }),
)
