import {createApp} from './app.js';
import {startServer} from './lifecycle.js';
await startServer(createApp());
