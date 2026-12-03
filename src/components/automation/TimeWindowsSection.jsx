import {
  Calendar, Check, ChevronDown, Clock, Edit, Moon, Plus, Save, Trash, X
} from '../Icons.jsx';
import WeeklyScheduleOverview from './WeeklyScheduleOverview.jsx';
import MoreInfo from '../MoreInfo.jsx';
import { describeDays, isOvernight, scheduleOutlook } from '../../utils/scheduleWindows.js';
import { GLASS_CARD, INNER_CARD, EMPTY_STATE, iconBadge, BTN_PRIMARY, BTN_SECONDARY, BTN_DANGER, BTN_ICON, ICON, INPUT_FIELD, SELECT_FIELD, statusBadge, TAP_TARGET } from '../../utils/designTokens.js';

const { useState } = React;

function WindowTypeButtons({ currentType, onSelect }) {
  return (
    <div className="flex gap-2">
      <button
        onClick={() => onSelect('migration')}
        className={`px-3 py-2 rounded text-sm font-semibold flex items-center gap-1 ${
          currentType === 'migration'
            ? 'bg-green-700 text-white'
            : 'bg-pb-surface2 dark:bg-gray-600 text-pb-text dark:text-gray-300 border border-pb-border dark:border-transparent'
        }`}
      >
        <Calendar size={14} />
        Migration<span className="hidden sm:inline"> Window</span>
      </button>
      <button
        onClick={() => onSelect('blackout')}
        className={`px-3 py-2 rounded text-sm font-semibold flex items-center gap-1 ${
          currentType === 'blackout'
            ? 'bg-red-600 text-white'
            : 'bg-pb-surface2 dark:bg-gray-600 text-pb-text dark:text-gray-300 border border-pb-border dark:border-transparent'
        }`}
      >
        <Moon size={14} />
        Blackout<span className="hidden sm:inline"> Window</span>
      </button>
    </div>
  );
}

export default function TimeWindowsSection({ automationConfig, savedConfig, automationStatus, saveAutomationConfig, collapsedSections, setCollapsedSections, setError, embedded }) {
  const [editingWindowIndex, setEditingWindowIndex] = useState(null);
  const [showTimeWindowForm, setShowTimeWindowForm] = useState(false);
  const [newWindowData, setNewWindowData] = useState({ name: '', type: 'migration', days: [], start_time: '00:00', end_time: '00:00' });
  const [confirmRemoveWindow, setConfirmRemoveWindow] = useState(null);

  const outerClass = embedded ? '' : GLASS_CARD + ' overflow-hidden';

  return (<>
        {/* Time Windows (Unified) */}
        <div className={outerClass}>
          {embedded
            ? <h3 className="text-base font-bold text-pb-text dark:text-white mb-4">Time Windows</h3>
            : <h2 className="text-xl font-bold text-pb-text dark:text-white mb-4">Time Windows</h2>
          }

          {/* Timezone Selector */}
          <div className="mb-2 flex items-center gap-3">
                <label htmlFor="pb-window-tz" className="text-sm font-medium text-pb-text dark:text-gray-300 shrink-0">
                  Timezone
                </label>
                <select
                  id="pb-window-tz"
                  value={automationConfig.schedule?.timezone || 'UTC'}
                  onChange={(e) => saveAutomationConfig({
                    schedule: {
                      ...automationConfig.schedule,
                      timezone: e.target.value
                    }
                  })}
                  className={`${SELECT_FIELD} flex-1 min-w-0 sm:flex-none sm:w-72`}
                >
                  <option value="UTC">UTC (Server Time)</option>
                  <option value="America/New_York">Eastern Time (ET)</option>
                  <option value="America/Chicago">Central Time (CT)</option>
                  <option value="America/Denver">Mountain Time (MT)</option>
                  <option value="America/Los_Angeles">Pacific Time (PT)</option>
                  <option value="America/Anchorage">Alaska Time (AK)</option>
                  <option value="Pacific/Honolulu">Hawaii Time (HT)</option>
                  <option value="Europe/London">London (GMT/BST)</option>
                  <option value="Europe/Paris">Paris (CET/CEST)</option>
                  <option value="Europe/Berlin">Berlin (CET/CEST)</option>
                  <option value="Europe/Moscow">Moscow (MSK)</option>
                  <option value="Asia/Dubai">Dubai (GST)</option>
                  <option value="Asia/Kolkata">India (IST)</option>
                  <option value="Asia/Shanghai">China (CST)</option>
                  <option value="Asia/Tokyo">Tokyo (JST)</option>
                  <option value="Asia/Singapore">Singapore (SGT)</option>
                  <option value="Australia/Sydney">Sydney (AEDT/AEST)</option>
                  <option value="Pacific/Auckland">Auckland (NZDT/NZST)</option>
                </select>
          </div>

          <MoreInfo
            className="text-xs text-pb-text2 dark:text-gray-400 mb-4"
            label="About time windows"
            detail={`Migration windows allow moves; blackout windows block them. All window times use the timezone above. Server time (UTC): ${new Date().toUTCString()}`}
          >
            {(() => {
              // Same rule as automigrate.py: no migration windows means any time.
              const mw = (automationConfig.schedule?.migration_windows || []).length;
              const bw = (automationConfig.schedule?.blackout_windows || []).length;
              if (mw && bw) return 'Moves run only inside a migration window, and never in a blackout.';
              if (mw) return 'Moves run only inside a migration window.';
              if (bw) return 'Moves may run any time outside the blackout windows.';
              return 'No windows set means migrations may run any time.';
            })()}
          </MoreInfo>

          {/* Weekly overview + live outlook */}
          <WeeklyScheduleOverview
            schedule={automationConfig.schedule}
            savedConfig={savedConfig}
            automationStatus={automationStatus}
            onEditWindow={setEditingWindowIndex}
          />

          {/* Combined Windows List */}
          {(() => {
            const migrationWindows = automationConfig.schedule?.migration_windows || [];
            const blackoutWindows = automationConfig.schedule?.blackout_windows || [];

            // The window that decides the (draft) schedule right now, if any.
            const activeNow = scheduleOutlook(automationConfig.schedule).window;

            // Combine both arrays with type information

            const allWindows = [
              ...migrationWindows.map((w, idx) => ({ ...w, type: 'migration', originalIndex: idx })),
              ...blackoutWindows.map((w, idx) => ({ ...w, type: 'blackout', originalIndex: idx }))
            ];

            if (allWindows.length === 0) {
              return (
                <div className={EMPTY_STATE + ' mb-3'}>
                  <div className="p-4 bg-slate-100 dark:bg-gradient-to-br dark:from-gray-700/50 dark:to-gray-800/50 rounded-2xl mb-4">
                    <Clock size={32} className="text-pb-text2 dark:text-pb-text3-dark" />
                  </div>
                  <p className="text-sm font-medium text-pb-text dark:text-gray-300 mb-1">No time windows configured</p>
                  <p className="text-xs text-pb-text2 dark:text-gray-400 max-w-xs">Add migration or blackout windows to control when automated migrations can run.</p>
                </div>
              );
            }

            return (
              <div className="space-y-2 mb-3">
                {allWindows.map((window, idx) => {
                  const isMigration = window.type === 'migration';
                  const isEditing = editingWindowIndex === idx;

                  return (
                    <div
                      key={`${window.type}-${window.originalIndex}`}
                      data-window-index={idx}
                      className={`p-3 rounded-lg border ${
                        isMigration
                          ? 'bg-green-50 dark:bg-green-900/10 border-green-300 dark:border-green-700'
                          : 'bg-red-50 dark:bg-red-900/10 border-red-300 dark:border-red-700'
                      }`}
                    >
                      {isEditing ? (
                        <div className="space-y-3">
                          {/* Type Toggle */}
                          <div>
                            <label className="block text-sm font-medium text-pb-text dark:text-gray-300 mb-2">Window Type</label>
                            <WindowTypeButtons
                              currentType={isMigration ? 'migration' : 'blackout'}
                              onSelect={(type) => {
                                if ((type === 'migration') === isMigration) return;
                                const newMigrationWindows = [...migrationWindows];
                                const newBlackoutWindows = [...blackoutWindows];
                                if (isMigration) {
                                  const [removed] = newMigrationWindows.splice(window.originalIndex, 1);
                                  newBlackoutWindows.push(removed);
                                } else {
                                  const [removed] = newBlackoutWindows.splice(window.originalIndex, 1);
                                  newMigrationWindows.push(removed);
                                }
                                saveAutomationConfig({
                                  schedule: {
                                    ...automationConfig.schedule,
                                    migration_windows: newMigrationWindows,
                                    blackout_windows: newBlackoutWindows
                                  }
                                });
                                setEditingWindowIndex(null);
                              }}
                            />
                          </div>

                          {/* Window Name */}
                          <div>
                            <label htmlFor={`tw-name-${idx}`} className="block text-sm font-medium text-pb-text dark:text-gray-300 mb-1">Window Name</label>
                            <input
                              id={`tw-name-${idx}`}
                              type="text"
                              value={window.name}
                              onChange={(e) => {
                                const targetArray = isMigration ? migrationWindows : blackoutWindows;
                                const newWindows = [...targetArray];
                                newWindows[window.originalIndex] = { ...window, name: e.target.value };

                                saveAutomationConfig({
                                  schedule: {
                                    ...automationConfig.schedule,
                                    [isMigration ? 'migration_windows' : 'blackout_windows']: newWindows
                                  }
                                });
                              }}
                              className={INPUT_FIELD}
                            />
                          </div>

                          {/* Days of Week */}
                          <fieldset className="min-w-0 border-0 p-0 m-0" aria-labelledby={`tw-days-${idx}`}>
                            <div className="flex items-center justify-between mb-2">
                              <label id={`tw-days-${idx}`} className="block text-sm font-medium text-pb-text dark:text-gray-300">Days of Week</label>
                              <label className="flex items-center cursor-pointer">
                                <input
                                  type="checkbox"
                                  checked={window.days?.length === 7}
                                  onChange={(e) => {
                                    const targetArray = isMigration ? migrationWindows : blackoutWindows;
                                    const newWindows = [...targetArray];
                                    newWindows[window.originalIndex] = {
                                      ...window,
                                      days: e.target.checked
                                        ? ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday']
                                        : []
                                    };

                                    saveAutomationConfig({
                                      schedule: {
                                        ...automationConfig.schedule,
                                        [isMigration ? 'migration_windows' : 'blackout_windows']: newWindows
                                      }
                                    });
                                  }}
                                  className={`w-4 h-4 border-gray-300 rounded ${
                                    isMigration ? 'text-green-600 focus:ring-green-500' : 'text-red-600 focus:ring-red-500'
                                  }`}
                                />
                                <span className="ml-2 text-xs font-semibold text-blue-600 dark:text-blue-400">All Days</span>
                              </label>
                            </div>
                            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                              {['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'].map(day => (
                                <label key={day} className="flex items-center">
                                  <input
                                    type="checkbox"
                                    checked={window.days?.includes(day)}
                                    onChange={(e) => {
                                      const targetArray = isMigration ? migrationWindows : blackoutWindows;
                                      const newWindows = [...targetArray];
                                      const currentDays = window.days || [];
                                      newWindows[window.originalIndex] = {
                                        ...window,
                                        days: e.target.checked
                                          ? [...currentDays, day]
                                          : currentDays.filter(d => d !== day)
                                      };

                                      saveAutomationConfig({
                                        schedule: {
                                          ...automationConfig.schedule,
                                          [isMigration ? 'migration_windows' : 'blackout_windows']: newWindows
                                        }
                                      });
                                    }}
                                    className={`w-4 h-4 border-gray-300 rounded ${
                                      isMigration ? 'text-green-600 focus:ring-green-500' : 'text-red-600 focus:ring-red-500'
                                    }`}
                                  />
                                  <span className="ml-2 text-sm text-pb-text dark:text-gray-300">{day.slice(0, 3)}</span>
                                </label>
                              ))}
                            </div>
                          </fieldset>

                          {/* Start/End Time */}
                          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                            <div>
                              <label htmlFor={`tw-start-${idx}`} className="block text-sm font-medium text-pb-text dark:text-gray-300 mb-1">Start Time</label>
                              <div className="flex gap-2">
                                <select
                                  id={`tw-start-${idx}`}
                                  aria-label="Start hour"
                                  value={window.start_time?.split(':')[0] || '00'}
                                  onChange={(e) => {
                                    const targetArray = isMigration ? migrationWindows : blackoutWindows;
                                    const newWindows = [...targetArray];
                                    const currentMinute = window.start_time?.split(':')[1] || '00';
                                    newWindows[window.originalIndex] = { ...window, start_time: `${e.target.value}:${currentMinute}` };
                                    saveAutomationConfig({
                                      schedule: {
                                        ...automationConfig.schedule,
                                        [isMigration ? 'migration_windows' : 'blackout_windows']: newWindows
                                      }
                                    });
                                  }}
                                  className={`${SELECT_FIELD} flex-1`}
                                >
                                  {Array.from({ length: 24 }, (_, i) => (
                                    <option key={i} value={i.toString().padStart(2, '0')}>
                                      {i.toString().padStart(2, '0')}
                                    </option>
                                  ))}
                                </select>
                                <span className="flex items-center text-pb-text2 dark:text-gray-400">:</span>
                                <select
                                  aria-label="Start minute"
                                  value={window.start_time?.split(':')[1] || '00'}
                                  onChange={(e) => {
                                    const targetArray = isMigration ? migrationWindows : blackoutWindows;
                                    const newWindows = [...targetArray];
                                    const currentHour = window.start_time?.split(':')[0] || '00';
                                    newWindows[window.originalIndex] = { ...window, start_time: `${currentHour}:${e.target.value}` };
                                    saveAutomationConfig({
                                      schedule: {
                                        ...automationConfig.schedule,
                                        [isMigration ? 'migration_windows' : 'blackout_windows']: newWindows
                                      }
                                    });
                                  }}
                                  className={`${SELECT_FIELD} flex-1`}
                                >
                                  {Array.from({ length: 12 }, (_, i) => i * 5).map(minute => (
                                    <option key={minute} value={minute.toString().padStart(2, '0')}>
                                      {minute.toString().padStart(2, '0')}
                                    </option>
                                  ))}
                                  <option value="59">59 (End of Hour)</option>
                                </select>
                              </div>
                            </div>
                            <div>
                              <label htmlFor={`tw-end-${idx}`} className="block text-sm font-medium text-pb-text dark:text-gray-300 mb-1">End Time</label>
                              <div className="flex gap-2">
                                <select
                                  id={`tw-end-${idx}`}
                                  aria-label="End hour"
                                  value={window.end_time?.split(':')[0] || '00'}
                                  onChange={(e) => {
                                    const targetArray = isMigration ? migrationWindows : blackoutWindows;
                                    const newWindows = [...targetArray];
                                    const currentMinute = window.end_time?.split(':')[1] || '00';
                                    newWindows[window.originalIndex] = { ...window, end_time: `${e.target.value}:${currentMinute}` };
                                    saveAutomationConfig({
                                      schedule: {
                                        ...automationConfig.schedule,
                                        [isMigration ? 'migration_windows' : 'blackout_windows']: newWindows
                                      }
                                    });
                                  }}
                                  className={`${SELECT_FIELD} flex-1`}
                                >
                                  {Array.from({ length: 24 }, (_, i) => (
                                    <option key={i} value={i.toString().padStart(2, '0')}>
                                      {i.toString().padStart(2, '0')}
                                    </option>
                                  ))}
                                </select>
                                <span className="flex items-center text-pb-text2 dark:text-gray-400">:</span>
                                <select
                                  aria-label="End minute"
                                  value={window.end_time?.split(':')[1] || '00'}
                                  onChange={(e) => {
                                    const targetArray = isMigration ? migrationWindows : blackoutWindows;
                                    const newWindows = [...targetArray];
                                    const currentHour = window.end_time?.split(':')[0] || '00';
                                    newWindows[window.originalIndex] = { ...window, end_time: `${currentHour}:${e.target.value}` };
                                    saveAutomationConfig({
                                      schedule: {
                                        ...automationConfig.schedule,
                                        [isMigration ? 'migration_windows' : 'blackout_windows']: newWindows
                                      }
                                    });
                                  }}
                                  className={`${SELECT_FIELD} flex-1`}
                                >
                                  {Array.from({ length: 12 }, (_, i) => i * 5).map(minute => (
                                    <option key={minute} value={minute.toString().padStart(2, '0')}>
                                      {minute.toString().padStart(2, '0')}
                                    </option>
                                  ))}
                                  <option value="59">59 (End of Hour)</option>
                                </select>
                              </div>
                            </div>
                          </div>

                          {/* Done Button */}
                          <div className="flex gap-2">
                            <button
                              onClick={() => setEditingWindowIndex(null)}
                              className="px-3 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded text-sm font-semibold flex items-center justify-center gap-1.5"
                              title="Done"
                            >
                              <Check size={14} />
                              <span className="hidden sm:inline">Done</span>
                            </button>
                          </div>
                        </div>
                      ) : (
                        <div className="flex items-start gap-2">
                          {/* Window Info: badge + name on one line, schedule below */}
                          <div className="flex-1 min-w-0">
                            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                              <span className={`px-1.5 py-0.5 rounded text-[11px] sm:text-xs font-semibold tracking-wide ${
                                isMigration ? 'bg-green-700 text-white' : 'bg-red-600 text-white'
                              }`}>
                                {isMigration ? 'MIGRATION' : 'BLACKOUT'}
                              </span>
                              <span className="font-medium text-pb-text dark:text-white break-words min-w-0">
                                {window.name || `${isMigration ? 'Migration' : 'Blackout'} ${window.originalIndex + 1}`}
                              </span>
                              {activeNow && activeNow === (isMigration ? migrationWindows : blackoutWindows)[window.originalIndex] && (
                                <span className={statusBadge(isMigration ? 'green' : 'red')}>Active now</span>
                              )}
                              {window.enabled === false && (
                                <span className={statusBadge('gray')}>Disabled</span>
                              )}
                            </div>
                            <div className="mt-1 text-sm text-pb-text2 dark:text-gray-400 tabular-nums">
                              {describeDays(window.days)} · <span className="whitespace-nowrap">{window.start_time}–{window.end_time}</span>
                              {isOvernight(window) && (
                                <span
                                  className="ml-1 text-xs"
                                  title={`Runs past midnight: starts ${window.start_time} on ${describeDays(window.days)} and ends ${window.end_time} the next morning.`}
                                >(overnight)</span>
                              )}
                            </div>
                          </div>

                          {/* Action Buttons */}
                          <button
                            onClick={() => setEditingWindowIndex(idx)}
                            className={`${TAP_TARGET} ${BTN_SECONDARY} shrink-0 !px-2.5 !py-1 !gap-1`}
                            aria-label={`Edit ${window.name}`}
                            title="Edit"
                          >
                            <Edit size={14} />
                            <span className="hidden sm:inline">Edit</span>
                          </button>
                          <button
                            onClick={() => {
                              const windowId = `${isMigration ? 'migration' : 'blackout'}-${window.originalIndex}`;

                              // Two-click pattern: first click sets confirm state, second click executes
                              if (confirmRemoveWindow?.id === windowId) {
                                // Second click - execute the removal
                                const targetArray = isMigration ? migrationWindows : blackoutWindows;
                                const newWindows = [...targetArray];
                                newWindows.splice(window.originalIndex, 1);

                                saveAutomationConfig({
                                  schedule: {
                                    ...automationConfig.schedule,
                                    [isMigration ? 'migration_windows' : 'blackout_windows']: newWindows
                                  }
                                });
                                setConfirmRemoveWindow(null);
                              } else {
                                // First click - set confirm state
                                setConfirmRemoveWindow({ id: windowId, type: isMigration ? 'migration' : 'blackout' });
                              }
                            }}
                            className={`${TAP_TARGET} ${BTN_SECONDARY} shrink-0 !px-2.5 !py-1 !gap-1 ${
                              confirmRemoveWindow?.id === `${isMigration ? 'migration' : 'blackout'}-${window.originalIndex}`
                                ? '!bg-red-600 !text-white !border-red-600 hover:!bg-red-700'
                                : '!text-red-700 dark:!text-red-400'
                            }`}
                            aria-label={`Remove ${window.name}`}
                            title="Remove"
                          >
                            <Trash size={14} />
                            {confirmRemoveWindow?.id === `${isMigration ? 'migration' : 'blackout'}-${window.originalIndex}` ? 'Confirm?' : <span className="hidden sm:inline">Remove</span>}
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            );
          })()}

          {/* Add Window Form */}
          {showTimeWindowForm ? (
            <div className={`rounded-lg p-4 mb-3 border ${
              newWindowData.type === 'migration'
                ? 'bg-green-50 dark:bg-green-900/20 border-green-300 dark:border-green-700'
                : 'bg-red-50 dark:bg-red-900/20 border-red-300 dark:border-red-700'
            }`}>
              <h4 className="font-semibold text-pb-text dark:text-white mb-3">Add Time Window</h4>
              <div className="space-y-3">
                {/* Type Toggle */}
                <div>
                  <label className="block text-sm font-medium text-pb-text dark:text-gray-300 mb-2">Window Type</label>
                  <WindowTypeButtons
                    currentType={newWindowData.type}
                    onSelect={(type) => setNewWindowData({ ...newWindowData, type })}
                  />
                </div>

                {/* Window Name */}
                <div>
                  <label htmlFor="tw-new-name" className="block text-sm font-medium text-pb-text dark:text-gray-300 mb-1">
                    Window Name
                  </label>
                  <input
                    id="tw-new-name"
                    type="text"
                    value={newWindowData.name}
                    onChange={(e) => setNewWindowData({ ...newWindowData, name: e.target.value })}
                    placeholder={newWindowData.type === 'migration' ? 'e.g., Weekend Maintenance' : 'e.g., Business Hours'}
                    className={INPUT_FIELD}
                  />
                </div>

                {/* Days of Week */}
                <fieldset className="min-w-0 border-0 p-0 m-0" aria-labelledby="tw-new-days">
                  <div className="flex items-center justify-between mb-2">
                    <label id="tw-new-days" className="block text-sm font-medium text-pb-text dark:text-gray-300">
                      Days of Week
                    </label>
                    <label className="flex items-center cursor-pointer">
                      <input
                        type="checkbox"
                        checked={newWindowData.days.length === 7}
                        onChange={(e) => {
                          setNewWindowData({
                            ...newWindowData,
                            days: e.target.checked
                              ? ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday']
                              : []
                          });
                        }}
                        className={`w-4 h-4 border-gray-300 rounded ${
                          newWindowData.type === 'migration'
                            ? 'text-green-600 focus:ring-green-500'
                            : 'text-red-600 focus:ring-red-500'
                        }`}
                      />
                      <span className="ml-2 text-xs font-semibold text-blue-600 dark:text-blue-400">All Days</span>
                    </label>
                  </div>
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                    {['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'].map(day => (
                      <label key={day} className="flex items-center">
                        <input
                          type="checkbox"
                          checked={newWindowData.days.includes(day)}
                          onChange={(e) => {
                            if (e.target.checked) {
                              setNewWindowData({ ...newWindowData, days: [...newWindowData.days, day] });
                            } else {
                              setNewWindowData({ ...newWindowData, days: newWindowData.days.filter(d => d !== day) });
                            }
                          }}
                          className={`w-4 h-4 border-gray-300 rounded ${
                            newWindowData.type === 'migration'
                              ? 'text-green-600 focus:ring-green-500'
                              : 'text-red-600 focus:ring-red-500'
                          }`}
                        />
                        <span className="ml-2 text-sm text-pb-text dark:text-gray-300">{day.slice(0, 3)}</span>
                      </label>
                    ))}
                  </div>
                </fieldset>

                {/* Start/End Time */}
                <div>
                  <div className="flex items-center justify-between mb-2">
                    <label className="block text-sm font-medium text-pb-text dark:text-gray-300">
                      Time Range
                    </label>
                    <div className="flex gap-2">
                      <button
                        onClick={() => setNewWindowData({ ...newWindowData, start_time: '00:00', end_time: '23:59' })}
                        className="px-2 py-1 bg-purple-50 dark:bg-purple-900/30 text-purple-600 dark:text-purple-400 rounded text-xs font-semibold hover:bg-purple-50 dark:hover:bg-purple-900/50"
                      >
                        All Day
                      </button>
                      <button
                        onClick={() => setNewWindowData({ ...newWindowData, start_time: '09:00', end_time: '17:00' })}
                        className="px-2 py-1 bg-purple-50 dark:bg-purple-900/30 text-purple-600 dark:text-purple-400 rounded text-xs font-semibold hover:bg-purple-50 dark:hover:bg-purple-900/50"
                      >
                        Business Hours
                      </button>
                      <button
                        onClick={() => setNewWindowData({ ...newWindowData, start_time: '22:00', end_time: '06:00' })}
                        className="px-2 py-1 bg-purple-50 dark:bg-purple-900/30 text-purple-600 dark:text-purple-400 rounded text-xs font-semibold hover:bg-purple-50 dark:hover:bg-purple-900/50"
                      >
                        Night
                      </button>
                    </div>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label htmlFor="tw-new-start" className="block text-sm font-medium text-pb-text dark:text-gray-300 mb-1">
                        Start Time
                      </label>
                      <div className="flex gap-2">
                        <select
                          id="tw-new-start"
                          aria-label="Start hour"
                          value={newWindowData.start_time?.split(':')[0] || '00'}
                          onChange={(e) => {
                            const currentMinute = newWindowData.start_time?.split(':')[1] || '00';
                            setNewWindowData({ ...newWindowData, start_time: `${e.target.value}:${currentMinute}` });
                          }}
                          className={`${SELECT_FIELD} flex-1`}
                        >
                          {Array.from({ length: 24 }, (_, i) => (
                            <option key={i} value={i.toString().padStart(2, '0')}>
                              {i.toString().padStart(2, '0')}
                            </option>
                          ))}
                        </select>
                        <span className="flex items-center text-pb-text2 dark:text-gray-400">:</span>
                        <select
                          aria-label="Start minute"
                          value={newWindowData.start_time?.split(':')[1] || '00'}
                          onChange={(e) => {
                            const currentHour = newWindowData.start_time?.split(':')[0] || '00';
                            setNewWindowData({ ...newWindowData, start_time: `${currentHour}:${e.target.value}` });
                          }}
                          className={`${SELECT_FIELD} flex-1`}
                        >
                          {Array.from({ length: 12 }, (_, i) => i * 5).map(minute => (
                            <option key={minute} value={minute.toString().padStart(2, '0')}>
                              {minute.toString().padStart(2, '0')}
                            </option>
                          ))}
                          <option value="59">59 (End of Hour)</option>
                        </select>
                      </div>
                    </div>
                    <div>
                      <label htmlFor="tw-new-end" className="block text-sm font-medium text-pb-text dark:text-gray-300 mb-1">
                        End Time
                      </label>
                      <div className="flex gap-2">
                        <select
                          id="tw-new-end"
                          aria-label="End hour"
                          value={newWindowData.end_time?.split(':')[0] || '00'}
                          onChange={(e) => {
                            const currentMinute = newWindowData.end_time?.split(':')[1] || '00';
                            setNewWindowData({ ...newWindowData, end_time: `${e.target.value}:${currentMinute}` });
                          }}
                          className={`${SELECT_FIELD} flex-1`}
                        >
                          {Array.from({ length: 24 }, (_, i) => (
                            <option key={i} value={i.toString().padStart(2, '0')}>
                              {i.toString().padStart(2, '0')}
                            </option>
                          ))}
                        </select>
                        <span className="flex items-center text-pb-text2 dark:text-gray-400">:</span>
                        <select
                          aria-label="End minute"
                          value={newWindowData.end_time?.split(':')[1] || '00'}
                          onChange={(e) => {
                            const currentHour = newWindowData.end_time?.split(':')[0] || '00';
                            setNewWindowData({ ...newWindowData, end_time: `${currentHour}:${e.target.value}` });
                          }}
                          className={`${SELECT_FIELD} flex-1`}
                        >
                          {Array.from({ length: 12 }, (_, i) => i * 5).map(minute => (
                            <option key={minute} value={minute.toString().padStart(2, '0')}>
                              {minute.toString().padStart(2, '0')}
                            </option>
                          ))}
                          <option value="59">59 (End of Hour)</option>
                        </select>
                      </div>
                    </div>
                  </div>
                </div>

                {/* Save/Cancel Buttons */}
                <div className="flex gap-2">
                  <button
                    onClick={() => {
                      if (newWindowData.name && newWindowData.days.length > 0 && newWindowData.start_time && newWindowData.end_time) {
                        const isMigration = newWindowData.type === 'migration';
                        const targetArray = isMigration
                          ? (automationConfig.schedule?.migration_windows || [])
                          : (automationConfig.schedule?.blackout_windows || []);

                        const { type, ...windowData } = newWindowData;

                        saveAutomationConfig({
                          schedule: {
                            ...automationConfig.schedule,
                            [isMigration ? 'migration_windows' : 'blackout_windows']: [...targetArray, windowData]
                          }
                        });

                        setNewWindowData({ name: '', type: 'migration', days: [], start_time: '00:00', end_time: '00:00' });
                        setShowTimeWindowForm(false);
                      } else {
                        setError('Please fill in all fields');
                      }
                    }}
                    className={`${TAP_TARGET} ${BTN_PRIMARY}`}
                  >
                    <Save size={14} />
                    Add window
                  </button>
                  <button
                    onClick={() => {
                      setNewWindowData({ name: '', type: 'migration', days: [], start_time: '00:00', end_time: '00:00' });
                      setShowTimeWindowForm(false);
                    }}
                    className={BTN_SECONDARY}
                  >
                    <X size={14} />
                    Cancel
                  </button>
                </div>
              </div>
            </div>
          ) : (
            <button
              onClick={() => setShowTimeWindowForm(true)}
              className="px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-lg text-sm font-semibold flex items-center justify-center gap-1.5"
            >
              <Plus size={14} />
              Add Time Window
            </button>
          )}
        </div>

  </>);
}
