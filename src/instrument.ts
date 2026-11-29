import * as Sentry from "@sentry/node";
//  profiling
import { nodeProfilingIntegration } from "@sentry/profiling-node";
import "dotenv/config";

//  profiling
// Ensure to call this before importing any other modules!
Sentry.init({
  dsn: process.env.SENTRY_DSN,
  //  profiling
  integrations: [
    // Add our Profiling integration
    nodeProfilingIntegration(),
  ],
  //  profiling
  //  performance
  // Set tracesSampleRate to 1.0 to capture 100%
  // of transactions for tracing.
  // We recommend adjusting this value in production
  // Learn more at
  // https://docs.sentry.io/platforms/javascript/guides/hono/configuration/options/#tracesSampleRate
  tracesSampleRate: 1.0,
  //  performance
  //  profiling
  // Set profileSessionSampleRate to 1.0 to profile 100%
  // of profiling sessions, automatically tied to sampled traces.
  profileSessionSampleRate: 1.0,
  profileLifecycle: "trace",
  //  profiling
});
