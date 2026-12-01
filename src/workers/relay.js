// Outbox relay process:  npm run relay
// Safe to run several copies at once (FOR UPDATE SKIP LOCKED).

import { startRelay } from './outboxRelay.js';
import { onShutdown } from './lifecycle.js';

const stopRelay = startRelay();
onShutdown('Outbox relay', [stopRelay]);
