import { config, assertConfig } from './config.js';
import { makeStore } from './store.js';
import { makeFiles } from './files.js';
import { createApp } from './app.js';

assertConfig();
const app = createApp({ store: await makeStore(), files: await makeFiles() });
app.listen(config.port, '0.0.0.0', () => console.log(JSON.stringify({ msg: 'altered-portal listening', port: config.port, data: config.dataBackend, files: config.filesBackend })));
