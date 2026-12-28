/**
 * Give the clients of this server to the stores of the engine. server.ts imports
 * this file before each file that can open a store. A test registers its own
 * driver (test/pg-driver.ts).
 */
import { setStoreClients } from '@chat-recall/engine/core/store/clients.js';
import { pgPool, redis } from './clients.js';

setStoreClients({ pgPool, redis });
