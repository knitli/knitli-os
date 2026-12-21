import {
  OBSERVABILITY, bindings, defineGadgetsWorker,
  type DurableObjectMigration, type WranglerExtras,
} from "@gadgets/scripts/worker-config";

export default defineGadgetsWorker({
  name: "workshop-backend",
  entrypoint: ".wrangler/validate/src/server.ts",

  // `global_fetch_strictly_public` makes the global fetch() function strictly fetch from
  // the public internet in production, rather than the legacy behavior in which same-zone
  // requests go directly to origin bypassing Cloudflare. This flag is important to protect
  // against SSRF, particularly in the webFetch agent tool, but also generally.
  //
  // When self-hosting with `workerd` stand-alone, it is already the default behavior that the
  // global fetch() function blocks private-network IP addresses or hostnames that resolve to such
  // addresses.
  //
  // Note that `wrangler dev` intentionally reconfigures its global outbound to permit fetching
  // from any address (so local services on localhost stay reachable), so this flag effectively
  // only takes effect in production or when running workerd stand-alone. That's an acceptable
  // tradeoff for dev.
  compatibilityFlags: [
    "allow_irrevocable_stub_storage",
    "global_fetch_strictly_public",

    // The pi-ai inference layer wraps the official provider SDKs (@anthropic-ai/sdk, openai,
    // @google/genai), which need Node compatibility. Puppeteer (used for Gadget PDF exports)
    // also requires Node compatibility. Otherwise, we'd only need nodejs_als.
    "nodejs_compat",
  ],

  // Gatekeeper service bindings and the Workers AI binding are added by run-dev-server.ts in dev
  // and by the release manifest (scripts/release/manifest-lib.ts) in production.
  env: {
    // Wrangler will launch a Chrome instance locally to emulate the Browser Run API during
    // local development. Add `remote: true` to use a remote browser running on Cloudflare instead.
    BROWSER: bindings.browser(),

    // All DO classes (UserDurableObject, OverseerDurableObject, AdminSettings, PendingLogin, ...)
    // are reached via ctx.exports and need no explicit durable_objects binding.
    BLUEPRINTS: bindings.kv(),
    AVATARS: bindings.kv(),
    // Where each url id leads: the workspace it names, or whose gadget it names (url-ids-kv.ts).
    URL_IDS: bindings.kv(),
    BLUEPRINT_CONTENT: bindings.r2({ name: "gadgets-blueprint-content" }),
    // The images of feedback reports (feedback-reports.ts), and nothing else.
    FEEDBACK_IMAGES: bindings.r2({ name: "gadgets-feedback-images" }),
    LOADER: bindings.workerLoader(),
    // Fork: this deployment bundles the frontend as assets on the backend.
    ASSETS: bindings.assets(),

    // This version's id, which the frontend compares with the one new requests reach, to notice a
    // session still connected to an older version after a deploy.
    CF_VERSION_METADATA: bindings.versionMetadata(),
  },

  // Fork: this deployment bundles the frontend as assets on the backend.
  assets: {
    notFoundHandling: "single-page-application",
    runWorkerFirst: ["/api", "/api/*", "/blueprint-screenshot/*"],
  },
  // Fork: long-running agent turns need headroom above the default CPU limit.
  limits: { cpuMs: 300000 },
  // Fork: smart placement keeps the backend near its DOs.
  placement: { mode: "smart" },
  observability: {
    ...OBSERVABILITY,
    // Traces are free during the beta; spans bill against the Logs quota from 2026-10-01,
    // so revisit the sampling rate before then.
    traces: { enabled: true, headSamplingRate: 0.5 },
  },
});

export const wrangler = {
  build: { command: "pnpm run build:worker", watch_dir: "src" },
  kvPreviewIds: {
    BLUEPRINTS: "gadgets-blueprint-metadata", AVATARS: "gadgets-avatars", URL_IDS: "gadgets-url-ids",
  },
  // Fork: frontend bundle served as backend assets (see `assets` above).
  assetsDirectory: "../workshop-frontend/dist",
} satisfies WranglerExtras;

export const migrations: DurableObjectMigration[] = [
  { tag: "v0", new_sqlite_classes: ["UserDurableObject", "OverseerDurableObject"] },
  { tag: "v1", new_sqlite_classes: ["AdminSettings"] },
  // Sign-in via authentication gatekeepers: a short-lived PendingLogin DO bridges each gatekeeper
  // login back to the waiting browser.
  { tag: "v2", new_sqlite_classes: ["PendingLogin"] },
  { tag: "v3", new_sqlite_classes: ["UserDirectoryDurableObject"] },
  // Fork: voice session DO (see src/voice-session.ts).
  { tag: "v4", new_sqlite_classes: ["VoiceSession"] },
  // Upstream's v4 (the deployment-wide admin audit log, admin-audit.ts) collides with our already-applied
  // v4 VoiceSession tag, so it is appended under a fork tag; never renumber an applied tag.
  { tag: "v4-upstream-admin-audit", new_sqlite_classes: ["AdminAuditDurableObject"] },
  // The deployment-wide store of feedback reports (feedback-reports.ts). Upstream's own v5, which no
  // fork tag uses.
  { tag: "v5", new_sqlite_classes: ["FeedbackReportsDurableObject"] },
];
