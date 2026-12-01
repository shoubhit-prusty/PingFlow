// Child process: runs one relay pass. The parent starts it with
// FAULT_CRASH_POINT=relay_after_publish, so it dies after publishing to
// BullMQ but before marking the outbox rows as published.

import { relayOnce } from '../../src/workers/outboxRelay.js';

const published = await relayOnce();
console.log(`[child] published ${published} (no crash happened)`);
process.exit(0);
