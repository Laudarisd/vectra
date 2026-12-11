import { els, state } from './state.js';
import { loadHistory } from './chat-history.js';
import { render } from './chat-messages.js';
import { syncModelSelect, loadModels } from './model-connection.js';
import { syncLocalFormFromState, updateProviderUi, refreshLocalStatus } from './local-models.js';

// Start-up: reject an unknown saved provider, then fill the page from the saved state.
if (![...els.settingsProvider.options].some((option) => option.value === state.provider)) state.provider = 'openai';
els.settingsProvider.value = state.provider;
syncLocalFormFromState();
syncModelSelect();
updateProviderUi();
refreshLocalStatus().catch(() => {});
loadHistory().catch(() => {});
if (state.provider === 'localAuto') loadModels().catch(() => {});

// Draw the page for the first time.
render();
