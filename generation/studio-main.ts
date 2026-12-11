import {createStudioApp} from './studio.js';
import {startServer} from '../server/lifecycle.js';
await startServer(createStudioApp(),true);
