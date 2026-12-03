import { RefreshCw } from '../Icons.jsx';
import { API_BASE } from '../../utils/constants.js';
import { INPUT_FIELD, SELECT_FIELD, INNER_CARD } from '../../utils/designTokens.js';
import { ToggleRow } from '../Toggle.jsx';
import SecretField from '../SecretField.jsx';

export default function AIProviderSection({
  aiEnabled, setAiEnabled, aiProvider, setAiProvider,
  openaiKey, setOpenaiKey, openaiModel, setOpenaiModel,
  anthropicKey, setAnthropicKey, anthropicModel, setAnthropicModel,
  localUrl, setLocalUrl, localModel, setLocalModel,
  localLoadingModels, setLocalLoadingModels, localAvailableModels, setLocalAvailableModels,
  collapsedSections, setCollapsedSections,
  setError
}) {
  return (<>
                    <div className="mb-4">
                      <ToggleRow
                        label="AI-enhanced suggestions"
                        description="Ask an LLM to review and annotate migration suggestions"
                        checked={aiEnabled}
                        onChange={(e) => setAiEnabled(e.target.checked)}
                      />
                    </div>

                    {aiEnabled && (
                      <>
                        <div>
                          <label htmlFor="ai-provider" className="block text-sm font-medium text-pb-text dark:text-gray-300 mb-2">
                            AI Provider
                          </label>
                          <select
                            id="ai-provider"
                            value={aiProvider}
                            onChange={(e) => setAiProvider(e.target.value)}
                            className={`${SELECT_FIELD} w-full`}
                          >
                            <option value="none">Choose a provider…</option>
                            <option value="openai">OpenAI</option>
                            <option value="anthropic">Anthropic (Claude)</option>
                            <option value="local">Local LLM (Ollama)</option>
                          </select>
                          {(!aiProvider || aiProvider === 'none') && (
                            <p className="text-sm text-amber-700 dark:text-amber-400 mt-1.5">AI stays off until you choose a provider.</p>
                          )}
                        </div>

                        {aiProvider === 'openai' && (
                          <div className={`${INNER_CARD} space-y-3`}>
                            <h4 className="font-medium text-pb-text dark:text-white">OpenAI Configuration</h4>
                            <div>
                              <label className="block text-sm text-pb-text dark:text-gray-300 mb-1">
                                API Key
                              </label>
                              <SecretField label="OpenAI API key" placeholder="sk-..."
                                value={openaiKey} onChange={setOpenaiKey} />
                            </div>
                            <div>
                              <label className="block text-sm text-pb-text dark:text-gray-300 mb-1">
                                Model
                              </label>
                              <input
                                type="text"
                                aria-label="OpenAI model"
                                spellCheck={false}
                                autoCapitalize="off"
                                value={openaiModel}
                                onChange={(e) => setOpenaiModel(e.target.value)}
                                placeholder="gpt-4o"
                                className={INPUT_FIELD}
                              />
                              <p className="text-xs text-pb-text2 dark:text-gray-400 mt-1">
                                See available models at <a href="https://platform.openai.com/docs/models" target="_blank" rel="noopener noreferrer" className="text-blue-600 dark:text-blue-400 hover:underline">OpenAI Models</a>
                              </p>
                            </div>
                          </div>
                        )}

                        {aiProvider === 'anthropic' && (
                          <div className={`${INNER_CARD} space-y-3`}>
                            <h4 className="font-medium text-pb-text dark:text-white">Anthropic Configuration</h4>
                            <div>
                              <label className="block text-sm text-pb-text dark:text-gray-300 mb-1">
                                API Key
                              </label>
                              <SecretField label="Anthropic API key" placeholder="sk-ant-..."
                                value={anthropicKey} onChange={setAnthropicKey} />
                            </div>
                            <div>
                              <label className="block text-sm text-pb-text dark:text-gray-300 mb-1">
                                Model
                              </label>
                              <input
                                type="text"
                                aria-label="Anthropic model"
                                spellCheck={false}
                                autoCapitalize="off"
                                value={anthropicModel}
                                onChange={(e) => setAnthropicModel(e.target.value)}
                                placeholder="claude-sonnet-5-5"
                                className={INPUT_FIELD}
                              />
                              <p className="text-xs text-pb-text2 dark:text-gray-400 mt-1">
                                See available models at <a href="https://docs.anthropic.com/en/docs/about-claude/models" target="_blank" rel="noopener noreferrer" className="text-blue-600 dark:text-blue-400 hover:underline">Anthropic Models</a>
                              </p>
                            </div>
                          </div>
                        )}

                        {aiProvider === 'local' && (
                          <div className={`${INNER_CARD} space-y-3`}>
                            <h4 className="font-medium text-pb-text dark:text-white">Local LLM (Ollama) Configuration</h4>
                            <div>
                              <label className="block text-sm font-medium text-pb-text dark:text-gray-300 mb-1">
                                Ollama Base URL
                              </label>
                              <input
                                type="text"
                                aria-label="Ollama base URL"
                                spellCheck={false}
                                autoCapitalize="off"
                                value={localUrl}
                                onChange={(e) => setLocalUrl(e.target.value)}
                                className={INPUT_FIELD}
                                placeholder="http://localhost:11434"
                              />
                              <p className="text-xs text-pb-text2 dark:text-gray-400 mt-1">The URL where Ollama is running</p>
                            </div>
                            <div>
                              <div className="flex items-center justify-between mb-1">
                                <label className="block text-sm font-medium text-pb-text dark:text-gray-300">
                                  Model
                                </label>
                                <button
                                  onClick={async () => {
                                    setLocalLoadingModels(true);
                                    try {
                                      const response = await fetch(`${API_BASE}/ai-models`, {
                                        method: 'POST',
                                        headers: { 'Content-Type': 'application/json' },
                                        body: JSON.stringify({
                                          provider: 'local',
                                          base_url: localUrl
                                        })
                                      });
                                      const data = await response.json();
                                      if (data.success) {
                                        setLocalAvailableModels(data.models || []);
                                      } else {
                                        setError('Failed to fetch models: ' + (data.error || 'Unknown error'));
                                      }
                                    } catch (error) {
                                      setError('Error fetching models: ' + error.message);
                                    } finally {
                                      setLocalLoadingModels(false);
                                    }
                                  }}
                                  disabled={localLoadingModels}
                                  className="flex items-center gap-1 px-2 py-1 text-xs bg-blue-500 text-white rounded hover:bg-blue-600 disabled:bg-gray-400"
                                >
                                  <RefreshCw size={12} className={localLoadingModels ? 'animate-spin' : ''} />
                                  {localLoadingModels ? 'Loading…' : 'Refresh Models'}
                                </button>
                              </div>
                              {localAvailableModels.length > 0 ? (
                                <select
                                  aria-label="Ollama model"
                                  value={localModel}
                                  onChange={(e) => setLocalModel(e.target.value)}
                                  className={`${SELECT_FIELD} w-full`}
                                >
                                  {/* Keep the saved model listed, so the box shows what will be saved. */}
                                  {localModel && !localAvailableModels.includes(localModel) && (
                                    <option value={localModel}>{localModel} (not on this server)</option>
                                  )}
                                  {localAvailableModels.map(model => (
                                    <option key={model} value={model}>{model}</option>
                                  ))}
                                </select>
                              ) : (
                                <input
                                  type="text"
                                  aria-label="Ollama model"
                                  spellCheck={false}
                                  autoCapitalize="off"
                                  value={localModel}
                                  onChange={(e) => setLocalModel(e.target.value)}
                                  className={INPUT_FIELD}
                                  placeholder="llama3.1:8b"
                                />
                              )}
                              <p className="text-xs text-pb-text2 dark:text-gray-400 mt-1">Ollama model to use for recommendations</p>
                            </div>
                            <div className="bg-blue-50 dark:bg-blue-900/30 border border-blue-200 dark:border-blue-800 rounded p-3">
                              <p className="text-sm text-blue-800 dark:text-blue-200">
                                Ollama must be installed and running (<a href="https://ollama.ai" target="_blank" rel="noopener noreferrer" className="underline">ollama.ai</a>).
                              </p>
                            </div>
                          </div>
                        )}
                      </>
                    )}
  </>);
}
