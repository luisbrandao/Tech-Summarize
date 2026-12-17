import { debounce, isTrueBoolean } from '../../../utils.js';
import { getContext, extension_settings, renderExtensionTemplateAsync } from '../../../extensions.js';
import {
    activateSendButtons,
    deactivateSendButtons,
    animation_duration,
    eventSource,
    event_types,
    extension_prompt_roles,
    extension_prompt_types,
    generateQuietPrompt,
    saveSettingsDebounced,
    substituteParamsExtended,
    generateRaw,
    getMaxPromptTokens,
    setExtensionPrompt,
    animation_easing,
} from '../../../../script.js';
import { loadMovingUIState, power_user } from '../../../power-user.js';
import { dragElement } from '../../../RossAscends-mods.js';
import { getTokenCountAsync } from '../../../tokenizers.js';
import { debounce_timeout } from '../../../constants.js';
import { SlashCommandParser } from '../../../slash-commands/SlashCommandParser.js';
import { SlashCommand } from '../../../slash-commands/SlashCommand.js';
import { ARGUMENT_TYPE, SlashCommandArgument, SlashCommandNamedArgument } from '../../../slash-commands/SlashCommandArgument.js';
import { macros, MacroCategory } from '../../../macros/macro-system.js';
import { commonEnumProviders } from '../../../slash-commands/SlashCommandCommonEnumsProvider.js';
import { removeReasoningFromString } from '../../../reasoning.js';
import { MacrosParser } from '/scripts/macros.js';
import { callGenericPopup, POPUP_TYPE, POPUP_RESULT } from '../../../popup.js';
import { parseEdits, locateEdits, applyEdits, describeFailures, renderDiffHtml, editPreview, splitLogDays } from './patch.js';

const MODULE_NAME = 'tech_summarize';
const SETTINGS_KEY = 'tech_summarize';

// Derive the extension name from the script URL for renderExtensionTemplateAsync.
// Built-in: "memory" | Third-party: "third-party/Tech-Summarize"
const extensionName = new URL('.', import.meta.url).pathname
    .replace(/^\/scripts\/extensions\//, '')
    .replace(/\/$/, '');

/** Shorthand accessor for this extension's settings. */
function settings() {
    return extension_settings[SETTINGS_KEY];
}

async function countSourceTokens(text, padding = 0) {
    return await getTokenCountAsync(text, padding);
}

async function getSourceContextSize() {
    const overrideLength = settings().overrideResponseLength;
    return getMaxPromptTokens(overrideLength);
}

const saveChatDebounced = debounce(() => getContext().saveChat(), debounce_timeout.relaxed);

const prompt_builders = {
    DEFAULT: 0,
    RAW_BLOCKING: 1,
    RAW_NON_BLOCKING: 2,
    CONNECTION_PROFILE: 3,
    // Like CONNECTION_PROFILE but uses the Classic message strategy: feed as many of the most recent
    // messages as fit and re-summarize the whole chat each run, instead of windowing only the
    // not-yet-summarized messages forward from an anchor.
    CONNECTION_PROFILE_CLASSIC: 4,
};

// --- Section definitions ---
const summarySections = ['characters', 'body', 'lore'];

// Base directory of this extension, derived from import.meta.url for portability.
const extensionBaseUrl = new URL('.', import.meta.url).toString();

// Default prompts loaded from external files at init time.
const defaultSectionPrompts = {
    characters: '',
    body: '',
    lore: '',
};

// Default patch-mode instruction (edit-block format), loaded from default-prompt-patch.txt.
let defaultPatchPrompt = '';
// Default "compact older days" instruction for the events log, loaded from default-prompt-compact.txt.
let defaultCompactPrompt = '';

/**
 * Load default prompts from text files next to this script.
 * Uses extensionBaseUrl so paths survive if the plugin is moved/renamed.
 */
async function loadDefaultPrompts() {
    const fetchPrompt = async (filename) => {
        try {
            const response = await fetch(new URL(filename, extensionBaseUrl));
            if (response.ok) return (await response.text()).trim();
            console.warn(`Failed to load default prompt ${filename}: ${response.status}`);
        } catch (error) {
            console.warn(`Error loading default prompt ${filename}:`, error);
        }
        return '';
    };
    for (const section of summarySections) {
        defaultSectionPrompts[section] = await fetchPrompt(`default-prompt-${section}.txt`);
    }
    defaultPatchPrompt = await fetchPrompt('default-prompt-patch.txt');
    defaultCompactPrompt = await fetchPrompt('default-prompt-compact.txt');
}

/**
 * A section's summarize prompt: the user's own when they customized it, else the shipped default.
 * Only prompts that differ from the default are stored, so edits to the default files reach
 * everyone who never changed them.
 */
function getSectionPrompt(section) {
    return settings().sections?.[section]?.prompt || defaultSectionPrompts[section] || '';
}

/** cyrb53 string hash of a prompt, normalized the way defaults are loaded (LF, trimmed). */
function hashPrompt(text) {
    const str = String(text ?? '').replace(/\r\n?/g, '\n').trim();
    let h1 = 0xdeadbeef;
    let h2 = 0x41c6ce57;
    for (let i = 0; i < str.length; i++) {
        const ch = str.charCodeAt(i);
        h1 = Math.imul(h1 ^ ch, 2654435761);
        h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return 4294967296 * (2097151 & h2) + (h1 >>> 0);
}

// Hashes of every default prompt shipped up to v1.4.0. Before v1.5.0 the defaults were copied into
// settings on first load, so an untouched install still holds one of these texts verbatim; matching
// them exactly is how loadSettings() tells "never customized" from a real user edit.
const LEGACY_DEFAULT_PROMPT_HASHES = new Set([
    5286420259261247, 7829263985647822, 4284985498773545, 5510956240556211, 6999547682684433, 4359732269675280,
    4422885038723963, 5751532996678035, 3371031577254218, 3714617458360309, 6130303459306102,
]);

const defaultSectionLabels = {
    characters: 'Characters',
    body: 'Events & Plot',
    lore: 'World & Lore',
};

const defaultTemplate = '<roleplay_abstract>\n<session_characters>\n{{summary_characters}}\n</session_characters>\n\n<session_timeline>\n{{summary_body}}\n</session_timeline>\n\n<session_lore>\n{{summary_lore}}\n</session_lore>\n</roleplay_abstract>';

const defaultSettings = {
    SkipWIAN: false,
    source: 'main',
    template: defaultTemplate,
    position: extension_prompt_types.IN_PROMPT,
    role: extension_prompt_roles.SYSTEM,
    scan: false,
    depth: 2,
    overrideResponseLength: 0,
    overrideResponseLengthMin: 0,
    overrideResponseLengthMax: 4096,
    overrideResponseLengthStep: 16,
    maxMessagesPerRequest: 0,
    maxMessagesPerRequestMin: 0,
    maxMessagesPerRequestMax: 250,
    maxMessagesPerRequestStep: 1,
    // [Raw/Profile, incremental] Already-summarized messages re-sent before the new ones as context.
    overlapMessages: 0,
    overlapMessagesMin: 0,
    overlapMessagesMax: 50,
    overlapMessagesStep: 1,
    prompt_builder: prompt_builders.DEFAULT,
    // [Connection profile builder] Independent connection for summarization, so it can run on a
    // different model than the main reply. "current" = SillyTavern's active connection profile.
    connectionProfile: 'current',
    // [Connection profile builder] Completion preset. "current" = the profile's own preset.
    completionPreset: 'current',
    // [Connection profile builder] Context budget (tokens) for composing the summary prompt.
    // 0 = auto: use the profile/preset's own context size (falling back to the app's max context).
    connectionContextSize: 0,
    // Patch mode: the model sends edit blocks against the stored summary instead of rewriting it.
    patchMode: true,
    // Show a diff of the proposed summary and wait for approval before storing it.
    reviewChanges: true,
    // [Patch mode] Extra turns spent asking the model to fix edits that could not be applied.
    patchMaxRetries: 2,
    // [Patch mode] Edit-format instruction appended to the section prompt (default loaded from file).
    patchPrompt: '',
    // [Compact older days] How many of the most recent days of the events log keep full detail.
    compactKeepDays: 2,
    // [Compact older days] Size of a condensed day: this percentage of the original's word count,
    // never below the floor. There is no upper limit, so a huge day keeps its share.
    compactRatio: 33,
    compactFloorWords: 150,
    // [Compact older days] Instruction for condensing one day ('' = shipped default).
    compactPrompt: '',
    // Per-section settings (prompts populated after loadDefaultPrompts)
    sections: {
        characters: { prompt: '', content: '' },
        body: { prompt: '', content: '' },
        lore: { prompt: '', content: '' },
    },
};

/**
 * Assemble the combined summary from all sections into the injection template.
 * @returns {string} Formatted memory value ready for injection
 */
function formatMemoryValue() {
    const sections = settings().sections || {};
    const chars = (sections.characters && sections.characters.content) || '';
    const body = (sections.body && sections.body.content) || '';
    const lore = (sections.lore && sections.lore.content) || '';

    if (!chars && !body && !lore) {
        return '';
    }

    const template = settings().template || defaultTemplate;
    return substituteParamsExtended(template, {
        summary_characters: chars.trim(),
        summary_body: body.trim(),
        summary_lore: lore.trim(),
        // Keep backward compat: {{summary}} resolves to the combined text
        summary: [chars.trim(), body.trim(), lore.trim()].filter(Boolean).join('\n\n'),
    });
}

// --- Settings load/save ---

function loadSettings() {
    if (Object.keys(settings()).length === 0) {
        Object.assign(settings(), defaultSettings);
    }

    for (const key of Object.keys(defaultSettings)) {
        if (key === 'sections') continue;
        if (settings()[key] === undefined) {
            settings()[key] = defaultSettings[key];
        }
    }

    // Migrate: if old-style prompt/content exist but no sections, migrate
    if (settings().patchPrompt && LEGACY_DEFAULT_PROMPT_HASHES.has(hashPrompt(settings().patchPrompt))) {
        settings().patchPrompt = '';
    }

    if (!settings().sections) {
        settings().sections = JSON.parse(JSON.stringify(defaultSettings.sections));
        // If there was old prompt/content, put into body section
        if (settings().prompt && settings().prompt !== defaultSettings.prompt) {
            settings().sections.body.prompt = settings().prompt;
        }
    }

    // Ensure all sections exist with defaults
    for (const section of summarySections) {
        if (!settings().sections[section]) {
            settings().sections[section] = JSON.parse(JSON.stringify(defaultSettings.sections[section]));
        }
        const sec = settings().sections[section];
        // '' means "use the shipped default" (see getSectionPrompt). A stored prompt that is just
        // an older shipped default is cleared, so it follows the current one.
        if (!sec.prompt || LEGACY_DEFAULT_PROMPT_HASHES.has(hashPrompt(sec.prompt))) sec.prompt = '';
        if (sec.content === undefined) sec.content = '';
    }

    // Load global controls
    $('#ts_patch_mode').prop('checked', settings().patchMode);
    $('#ts_review_changes').prop('checked', settings().reviewChanges);
    $('#ts_patch_max_retries').val(settings().patchMaxRetries);
    $('#ts_compact_keep_days').val(settings().compactKeepDays);
    // Replaced in v1.6.0 by the ratio and floor; a flat cap starved the busiest days.
    delete settings().compactMaxWords;
    $('#ts_compact_ratio').val(settings().compactRatio);
    $('#ts_compact_floor_words').val(settings().compactFloorWords);
    // The ceiling was removed: it turned the percentage back into a flat cap on the busiest days.
    delete settings().compactCeilingWords;
    $('#ts_compact_prompt').val(settings().compactPrompt || defaultCompactPrompt);
    // '' means "use the shipped default", so improvements to default-prompt-patch.txt reach users
    // who never customized it; only a prompt that differs from the default is stored.
    $('#ts_patch_prompt').val(settings().patchPrompt || defaultPatchPrompt);
    $('#ts_skipWIAN').prop('checked', settings().SkipWIAN).trigger('input');
    $('#ts_template').val(settings().template).trigger('input');
    $('#ts_depth').val(settings().depth).trigger('input');
    $('#ts_role').val(settings().role).trigger('input');
    $(`input[name="ts_position"][value="${settings().position}"]`).prop('checked', true).trigger('input');
    $(`input[name="ts_prompt_builder"][value="${settings().prompt_builder}"]`).prop('checked', true).trigger('input');
    $('#ts_override_response_length').val(settings().overrideResponseLength).trigger('input');
    $('#ts_max_messages_per_request').val(settings().maxMessagesPerRequest).trigger('input');
    $('#ts_overlap_messages').val(settings().overlapMessages).trigger('input');
    $('#ts_include_wi_scan').prop('checked', settings().scan).trigger('input');
    populateConnectionProfiles();
    populateCompletionPresets();
    $('#ts_connection_context').val(settings().connectionContextSize);
    toggleConnectionBlock();

    // Load per-section controls
    for (const section of summarySections) {
        const sec = settings().sections[section];
        $(`#ts_section_content_${section}`).val(sec.content);
        $(`#ts_section_prompt_${section}`).val(getSectionPrompt(section));
    }
    refreshSectionAnchors();
}

// --- Global event handlers ---

function onSkipWIANInput() {
    const value = Boolean($(this).prop('checked'));
    settings().SkipWIAN = value;
    saveSettingsDebounced();
}

function onTemplateInput() {
    const value = $(this).val();
    settings().template = value;
    reinsertMemory();
    saveSettingsDebounced();
}

function onDepthInput() {
    const value = $(this).val();
    settings().depth = Number(value);
    reinsertMemory();
    saveSettingsDebounced();
}

function onRoleInput() {
    const value = $(this).val();
    settings().role = Number(value);
    reinsertMemory();
    saveSettingsDebounced();
}

function onPositionChange(e) {
    const value = e.target.value;
    settings().position = value;
    reinsertMemory();
    saveSettingsDebounced();
}

function onIncludeWIScanInput() {
    const value = !!$(this).prop('checked');
    settings().scan = value;
    reinsertMemory();
    saveSettingsDebounced();
}

function onPromptBuilderInput(e) {
    const value = Number(e.target.value);
    settings().prompt_builder = value;
    toggleConnectionBlock();
    saveSettingsDebounced();
}

function onOverrideResponseLengthInput() {
    const value = $(this).val();
    settings().overrideResponseLength = Number(value);
    $('#ts_override_response_length_value').text(settings().overrideResponseLength);
    saveSettingsDebounced();
}

function onMaxMessagesPerRequestInput() {
    const value = $(this).val();
    settings().maxMessagesPerRequest = Number(value);
    $('#ts_max_messages_per_request_value').text(settings().maxMessagesPerRequest);
    saveSettingsDebounced();
}

function onPatchModeInput() {
    settings().patchMode = Boolean($(this).prop('checked'));
    saveSettingsDebounced();
}

function onReviewChangesInput() {
    settings().reviewChanges = Boolean($(this).prop('checked'));
    saveSettingsDebounced();
}

function onPatchMaxRetriesInput() {
    settings().patchMaxRetries = Math.max(0, Math.min(5, Math.floor(Number($(this).val()) || 0)));
    saveSettingsDebounced();
}

function onCompactKeepDaysInput() {
    settings().compactKeepDays = Math.max(0, Math.floor(Number($(this).val()) || 0));
    saveSettingsDebounced();
}

function onCompactSizeInput() {
    settings().compactRatio = Math.max(5, Math.min(90, Math.floor(Number($('#ts_compact_ratio').val()) || 0)));
    settings().compactFloorWords = Math.max(30, Math.floor(Number($('#ts_compact_floor_words').val()) || 0));
    saveSettingsDebounced();
}

function onCompactPromptInput() {
    const value = String($(this).val());
    settings().compactPrompt = value.trim() === defaultCompactPrompt ? '' : value;
    saveSettingsDebounced();
}

function onPatchPromptInput() {
    const value = String($(this).val());
    settings().patchPrompt = value.trim() === defaultPatchPrompt ? '' : value;
    saveSettingsDebounced();
}

function onOverlapMessagesInput() {
    settings().overlapMessages = Number($(this).val());
    $('#ts_overlap_messages_value').text(settings().overlapMessages);
    saveSettingsDebounced();
}

// --- Connection profile UI ---

function populateConnectionProfiles() {
    const select = $('#ts_connection_profile');
    select.empty();
    select.append($('<option>').val('current').text('Use current connection'));
    try {
        const ctx = getContext();
        const profiles = ctx?.extensionSettings?.connectionManager?.profiles ?? [];
        for (const p of profiles) {
            if (p?.name) select.append($('<option>').val(p.name).text(p.name));
        }
    } catch (error) {
        console.warn('Tech-Summarize: failed to load connection profiles:', error);
    }
    select.val(settings().connectionProfile);
}

function populateCompletionPresets() {
    const select = $('#ts_completion_preset');
    select.empty();
    select.append($('<option>').val('current').text('Use connection profile default'));
    try {
        const ctx = getContext();
        const profile = resolveProfileByName(ctx, settings().connectionProfile);
        const apiId = profile?.mode === 'cc' ? 'openai' : 'textgenerationwebui';
        const presetManager = ctx.getPresetManager(apiId);
        const names = presetManager?.getPresetList?.()?.preset_names ?? [];
        const list = Array.isArray(names) ? names : Object.keys(names);
        for (const name of list) {
            select.append($('<option>').val(name).text(name));
        }
    } catch (error) {
        console.warn('Tech-Summarize: failed to load completion presets:', error);
    }
    select.val(settings().completionPreset);
}

/** Shows the connection profile controls only when a connection-profile builder is selected. */
function toggleConnectionBlock() {
    const usesProfile = [prompt_builders.CONNECTION_PROFILE, prompt_builders.CONNECTION_PROFILE_CLASSIC]
        .includes(settings().prompt_builder);
    $('#ts_connection_block').toggle(usesProfile);
    // The pointer and the overlap only steer the incremental builders; Classic and whole-chat
    // re-read the chat every run and always store at the newest message. The controls stay visible
    // (hiding them made them look deleted) but are disabled, with a note saying why.
    const incremental = isIncrementalBuilder();
    $('.ts_section_anchor input, #ts_overlap_messages').prop('disabled', !incremental);
    $('.ts_section_anchor, #ts_overlap_block').toggleClass('ts_inactive', !incremental);
    $('.ts_incremental_only_note').toggle(!incremental);
}

/** True for the builders that summarize only the messages after each section's pointer. */
function isIncrementalBuilder() {
    return [prompt_builders.RAW_BLOCKING, prompt_builders.RAW_NON_BLOCKING, prompt_builders.CONNECTION_PROFILE]
        .includes(settings().prompt_builder);
}

function onConnectionProfileChange() {
    settings().connectionProfile = String($(this).val());
    settings().completionPreset = 'current';
    populateCompletionPresets();
    saveSettingsDebounced();
}

function onCompletionPresetChange() {
    settings().completionPreset = String($(this).val());
    saveSettingsDebounced();
}

function onConnectionContextInput() {
    settings().connectionContextSize = Number($(this).val()) || 0;
    saveSettingsDebounced();
}

// --- Per-section event handlers ---

function onSectionContentInput(section) {
    const value = $(`#ts_section_content_${section}`).val();
    settings().sections[section].content = value;
    reinsertMemory();
    // Update the section in place on its existing anchor message rather than planting it at the
    // chat tail: a manual tweak doesn't extend coverage, so it must not advance the window (which
    // would strand the still-unsummarized messages before the tail). Falls back to the tail only
    // when the section has no anchor yet.
    const anchor = getIndexOfLatestChatSummary(getContext().chat, section);
    saveSectionToMessage(anchor >= 0 ? anchor : null, section);
    saveSettingsDebounced();
}

function onSectionPromptInput(section) {
    const value = $(`#ts_section_prompt_${section}`).val();
    settings().sections[section].prompt = String(value).trim() === defaultSectionPrompts[section] ? '' : value;
    saveSettingsDebounced();
}

function onSectionPromptRestoreClick(section) {
    $(`#ts_section_prompt_${section}`).val(defaultSectionPrompts[section]).trigger('input');
}

/**
 * Restore all section prompts and the injection template to their defaults.
 * Leaves the summary contents (and every other setting) untouched.
 */
function onResetPromptsClick() {
    for (const section of summarySections) {
        $(`#ts_section_prompt_${section}`).val(defaultSectionPrompts[section]).trigger('input');
    }
    $('#ts_template').val(defaultTemplate).trigger('input');
    $('#ts_patch_prompt').val(defaultPatchPrompt).trigger('input');
    $('#ts_compact_prompt').val(defaultCompactPrompt).trigger('input');
    toastr.success('Section prompts, patch and compact instructions and injection template restored to defaults.', 'Tech-Summarize');
}

// --- Chat memory storage ---

/**
 * Get the latest section-based memory from the chat.
 *
 * Each section's content is resolved independently: the sections summarize on their own cadence
 * (see {@link getIndexOfLatestChatSummary}), so a section's content can live on a different message
 * than another's. Taking all three from a single "latest" message would drop a section whose newest
 * value sits on an earlier message. We therefore take, per section, the value from the newest
 * message that actually *defines* that section's key.
 *
 * Resolving by key presence (not truthiness) matters in two ways: a section is only written on a
 * message that touched it (see {@link saveSectionToMessage}), so a present key is always that
 * section's real value — never a stale snapshot copied from another section's save; and a
 * deliberately cleared section (written as '') is honored instead of being shadowed by an older
 * non-empty value.
 *
 * @param {Array} chat Chat messages
 * @returns {object} Object with section contents: {characters, body, lore}
 */
function getLatestMemoryFromChat(chat) {
    const result = { characters: '', body: '', lore: '' };
    if (!Array.isArray(chat) || !chat.length) {
        return result;
    }

    const found = { characters: false, body: false, lore: false };
    const reversedChat = chat.slice().reverse();
    reversedChat.shift();
    for (let mes of reversedChat) {
        if (!mes.extra || !mes.extra.memory) continue;
        const mem = mes.extra.memory;

        // Legacy string format: a whole-chat summary stored as the body section.
        if (typeof mem === 'string') {
            if (!found.body) {
                result.body = mem;
                found.body = true;
            }
            continue;
        }

        for (const section of summarySections) {
            if (!found[section] && Object.prototype.hasOwnProperty.call(mem, section)) {
                result[section] = mem[section] || '';
                found[section] = true;
            }
        }
        if (found.characters && found.body && found.lore) break;
    }

    return result;
}

/**
 * Index of the message a section was last summarized up to — its per-section "consumed up to here"
 * anchor for the Raw and Connection-profile builders, which window the chat from this index forward.
 *
 * Each section tracks its own progress: the original bug was a single global marker, so summarizing
 * the first section planted an entry the other sections then mistook for "already summarized",
 * leaving them zero input. Now a section's content is stored under its own key (see
 * {@link saveSectionToMessage}) and the anchor is the **same message {@link getLatestMemoryFromChat}
 * reads that section's content from** — the newest message *defining* the key. Selecting on key
 * presence (not on non-emptiness) is deliberate: it ties the window position to the latest content
 * exactly, so the two can never point at different messages (a divergence would either strand the
 * messages between them or let a stale value shadow a fresh one). Because the next run windows from
 * anchor+1, each summary lands strictly after the current anchor, so the anchor only moves forward
 * and an empty/cleared value never gets shadowed by an older one.
 *
 * @param {Array} chat Chat messages
 * @param {string|null} section Section to look up; when null, any stored memory counts
 * @returns {number} Index of the anchoring message, or -1 if none
 */
function getIndexOfLatestChatSummary(chat, section = null) {
    if (!Array.isArray(chat) || !chat.length) {
        return -1;
    }

    const reversedChat = chat.slice().reverse();
    reversedChat.shift();
    for (let mes of reversedChat) {
        if (!mes.extra || !mes.extra.memory) continue;

        if (!section) {
            return chat.indexOf(mes);
        }

        const mem = mes.extra.memory;
        const defines = typeof mem === 'string'
            ? section === 'body'
            : Object.prototype.hasOwnProperty.call(mem, section);
        if (defines) return chat.indexOf(mes);
    }

    return -1;
}

function isContextChanged(context) {
    const newContext = getContext();
    if (newContext.groupId !== context.groupId
        || newContext.chatId !== context.chatId
        || (!newContext.groupId && (newContext.characterId !== context.characterId))) {
        console.log('Context changed, summary discarded');
        return true;
    }
    return false;
}

function onChatChanged() {
    const context = getContext();
    const latestMemory = getLatestMemoryFromChat(context.chat);
    setSectionContents(latestMemory, false);
    refreshSectionAnchors();
}

// --- Summarized-up-to pointer ---

/**
 * Show, per section, the index of the message it is summarized up to (its anchor) and the highest
 * index the pointer can take. Purely a view of {@link getIndexOfLatestChatSummary}: there is no
 * stored pointer to keep in sync.
 */
function refreshSectionAnchors() {
    const chat = getContext().chat || [];
    const last = chat.length - 2;
    for (const section of summarySections) {
        const anchor = getIndexOfLatestChatSummary(chat, section);
        $(`#ts_section_anchor_${section}`).val(anchor >= 0 ? anchor : '').attr('max', Math.max(0, last));
        $(`#ts_section_anchor_max_${section}`).text(last >= 0 ? last : '-');
    }
}

/**
 * Move a section's "summarized up to" pointer to another message.
 *
 * The pointer is not a number stored somewhere: it is whichever message most recently defines the
 * section's key (see the per-section windowing notes). Moving it therefore means storing the
 * current content on the target message and removing the section's key from every later message,
 * so the target becomes the newest one defining it. Going back drops the copies of this section
 * kept on those later messages (they were "restore previous" history); other sections on the same
 * messages are untouched.
 *
 * @param {string} section Section name
 * @param {string|number} value Requested message index
 */
function onSectionAnchorChange(section, value) {
    const chat = getContext().chat || [];
    const last = chat.length - 2;
    const requested = Math.floor(Number(value));
    if (last < 0 || value === '' || !Number.isFinite(requested)) {
        refreshSectionAnchors();
        return;
    }

    const target = Math.max(0, Math.min(last, requested));
    for (let i = target + 1; i < chat.length; i++) {
        const memory = chat[i]?.extra?.memory;
        if (typeof memory === 'string') {
            // Legacy whole-chat summary: it only ever stood for the body section.
            if (section === 'body') delete chat[i].extra.memory;
        } else if (memory && typeof memory === 'object') {
            delete memory[section];
        }
    }
    saveSectionToMessage(target, section);
    refreshSectionAnchors();
    const label = defaultSectionLabels[section] || section;
    toastr.info(`The next summary of ${label} starts at message #${target + 1}.`, 'Pointer moved');
}

/**
 * Set all section contents from an object and update the UI.
 * @param {object} memoryObj {characters, body, lore}
 * @param {boolean} saveToMessage Whether to save to chat message extra
 * @param {number|null} index Chat message index to save to
 */
function setSectionContents(memoryObj, saveToMessage, index = null) {
    const sections = settings().sections;
    for (const section of summarySections) {
        sections[section].content = memoryObj[section] || '';
        $(`#ts_section_content_${section}`).val(sections[section].content);
    }

    // Update the extension prompt injection
    const formatted = formatMemoryValue();
    setExtensionPrompt(MODULE_NAME, formatted, settings().position, settings().depth, settings().scan, settings().role);

    const context = getContext();
    if (saveToMessage && context.chat.length) {
        const idx = index ?? context.chat.length - 2;
        // On a one-message chat the second-to-last index is -1; both readers shift() the sole
        // message off, so a write there is unreadable. Skip persisting (it stays live in settings).
        if (idx < 0) return;
        const mes = context.chat[idx];
        const memory = ensureMessageMemory(mes);
        memory.characters = sections.characters.content;
        memory.body = sections.body.content;
        memory.lore = sections.lore.content;
        saveChatDebounced();
    }
}

/**
 * Normalize a message's memory storage so a per-section content write is safe: convert the legacy
 * string shape to `{ body }` and ensure `mes.extra.memory` is an object. Returns it to populate.
 *
 * @param {object} mes Chat message
 * @returns {object} The message's memory object
 */
function ensureMessageMemory(mes) {
    if (!mes.extra) mes.extra = {};
    let memory = mes.extra.memory;
    if (typeof memory === 'string') {
        memory = { body: memory };
    } else if (!memory || typeof memory !== 'object') {
        memory = {};
    }
    mes.extra.memory = memory;
    return memory;
}

/**
 * Set a single section's content and save.
 * @param {string} section Section name
 * @param {string} value Section content
 * @param {boolean} saveToMessage Whether to save to chat
 * @param {number|null} index Chat message index
 */
function setSectionContent(section, value, saveToMessage, index = null) {
    settings().sections[section].content = value;
    $(`#ts_section_content_${section}`).val(value);

    // Re-inject the combined prompt
    const formatted = formatMemoryValue();
    setExtensionPrompt(MODULE_NAME, formatted, settings().position, settings().depth, settings().scan, settings().role);

    if (saveToMessage) {
        saveSectionToMessage(index, section);
    }
}

/**
 * Persist section content onto a chat message.
 *
 * When `section` is given (the normal path), only that section's key is written, preserving any
 * sibling sections already stored on the message. Writing a single key — rather than a full
 * three-section snapshot from settings — is what keeps a section's save from clobbering another
 * section's value with a stale copy, so {@link getLatestMemoryFromChat} always resolves each
 * section's true latest content even when the sections anchor on different messages.
 *
 * @param {number|null} index Target message index; null = the second-to-last message
 * @param {string|null} section Section to write; null writes the full current snapshot (bulk save)
 */
function saveSectionToMessage(index = null, section = null) {
    const context = getContext();
    if (!context.chat.length) return;

    const sections = settings().sections;
    const idx = index ?? context.chat.length - 2;
    // One-message chat: second-to-last index is -1 and both readers shift() the sole message off,
    // so a write there can never be read back. Skip persisting (content stays live in settings).
    if (idx < 0) return;
    const mes = context.chat[idx];
    const memory = ensureMessageMemory(mes);
    if (section) {
        memory[section] = sections[section].content;
    } else {
        memory.characters = sections.characters.content;
        memory.body = sections.body.content;
        memory.lore = sections.lore.content;
    }
    saveChatDebounced();
    refreshSectionAnchors();
}

function reinsertMemory() {
    const formatted = formatMemoryValue();
    setExtensionPrompt(MODULE_NAME, formatted, settings().position, settings().depth, settings().scan, settings().role);
}

// --- Restore ---

/**
 * Restore a single section to its previous value by walking back through chat history.
 * Finds the most recent stored value that differs from the current content.
 * @param {string} section Section name (characters, body, lore)
 */
function onSectionContentRestoreClick(section) {
    const context = getContext();
    const currentContent = settings().sections[section].content || '';

    for (let i = context.chat.length - 2; i >= 0; i--) {
        const mes = context.chat[i];
        if (!mes.extra || !mes.extra.memory) continue;

        // Only messages that actually stored this section are restore points; per-section writes
        // mean other messages simply omit the key (treating that as '' would let an unrelated
        // save masquerade as a previous value).
        const stored = mes.extra.memory;
        let storedValue;
        if (typeof stored === 'string') {
            if (section !== 'body') continue;
            storedValue = stored;
        } else if (Object.prototype.hasOwnProperty.call(stored, section)) {
            storedValue = stored[section] || '';
        } else {
            continue;
        }

        if (storedValue !== currentContent) {
            setSectionContent(section, storedValue, true);
            return;
        }
    }

    // No different previous value found - clear the section
    if (currentContent) {
        setSectionContent(section, '', true);
    }
}

/**
 * Force-summarize a single section.
 * @param {string} section Section name
 * @param {boolean} quiet Suppress toast
 * @returns {Promise<string>} Summarized text
 */
async function forceSummarizeSection(section, quiet) {
    const context = getContext();
    const skipWIAN = settings().SkipWIAN;

    const label = defaultSectionLabels[section] || section;
    // The "Please wait" toast is sticky (timeOut: 0); clear it in finally so a thrown summarization
    // (e.g. an unconfigured connection profile or a backend error) can't leave it stuck on screen.
    const toast = quiet ? jQuery() : toastr.info(`Summarizing ${label}...`, 'Please wait', { timeOut: 0, extendedTimeOut: 0 });
    let value;
    try {
        value = await summarizeSectionMain(context, section, true, skipWIAN);
    } catch (error) {
        console.error('Tech-Summarize: summarization failed:', error);
        toastr.error(String(error?.message || error), `Failed to summarize ${label}`);
        return '';
    } finally {
        toastr.clear(toast);
    }

    // null = summarizeSectionMain already told the user why nothing was stored (no messages,
    // discarded review, failed patch); only an unexplained empty result gets the generic warning.
    if (!value) {
        if (value !== null) toastr.warning(`Failed to summarize ${label}`);
        return '';
    }

    return value;
}

/**
 * Force-summarize all sections.
 * @param {boolean} quiet Suppress toast
 * @returns {Promise<string>} Combined summary
 */
async function forceSummarizeChat(quiet) {
    const context = getContext();
    const skipWIAN = settings().SkipWIAN;

    // Sticky toast (timeOut: 0): clear it in finally so a thrown summarization can't leave it stuck.
    const toast = quiet ? jQuery() : toastr.info('Summarizing all sections...', 'Please wait', { timeOut: 0, extendedTimeOut: 0 });
    const results = [];
    // True once a section ended without a result but with its own explanation (see forceSummarizeSection).
    let explained = false;

    try {
        for (const section of summarySections) {
            const value = await summarizeSectionMain(context, section, true, skipWIAN);
            if (value) results.push(value);
            else if (value === null) explained = true;
            if (isContextChanged(context)) break;
        }
    } catch (error) {
        console.error('Tech-Summarize: summarization failed:', error);
        toastr.error(String(error?.message || error), 'Failed to summarize chat');
        return '';
    } finally {
        toastr.clear(toast);
    }

    if (results.length === 0) {
        if (!explained) toastr.warning('Failed to summarize chat');
        return '';
    }

    return results.join('\n\n');
}

const isProfileBuilder = () => [prompt_builders.CONNECTION_PROFILE, prompt_builders.CONNECTION_PROFILE_CLASSIC]
    .includes(settings().prompt_builder);

/**
 * Patch-mode instruction: the section prompt, then the stored summary verbatim, then the edit-format
 * rules. The summary is embedded here (rather than left to each builder's own "previous summary"
 * slot) so the model copies its SEARCH text from the exact string the edits are applied to, whatever
 * the builder — Classic otherwise only shows it through the injection template, if at all.
 */
function composePatchInstruction(sectionPrompt, patchPrompt, currentSummary) {
    return `${sectionPrompt}\n\n<current_summary>\n${currentSummary}\n</current_summary>\n\n${patchPrompt}`;
}

/**
 * Builds the request for the selected prompt builder without sending it.
 *
 * Every builder is reduced to the same shape so the patch flow can run extra turns on top of it:
 * `send(turns)` issues the request with `turns` ({role, content}[]: the model's earlier reply plus
 * our feedback) appended to the conversation, and `index` is the anchor message the result is
 * stored on (null = the second-to-last message, as Classic always did).
 *
 * @param {object} context SillyTavern context snapshot
 * @param {string} section Section name
 * @param {string} instruction Final summarize instruction (section prompt, plus patch rules in patch mode)
 * @param {boolean} skipWIAN Skip World Info / Author's Note (Classic builder)
 * @param {boolean} includePrevious Let the builder add the previous summary itself (false in patch
 *   mode, where the instruction already carries it)
 * @returns {Promise<{index: number|null, lock: boolean, send: (turns: object[]) => Promise<string>}|null>}
 *   null when there are no messages to summarize
 */
async function prepareSummaryJob(context, section, instruction, skipWIAN, includePrevious) {
    const builder = settings().prompt_builder;
    const responseLength = settings().overrideResponseLength;

    if ([prompt_builders.RAW_BLOCKING, prompt_builders.RAW_NON_BLOCKING].includes(builder)) {
        const { rawPrompt, lastUsedIndex } = await getRawSummaryPrompt(context, instruction, section, includePrevious);
        if (lastUsedIndex === null || lastUsedIndex === -1) return null;
        return {
            index: lastUsedIndex,
            lock: builder === prompt_builders.RAW_BLOCKING,
            send: async (turns) => removeReasoningFromString(await generateRaw({
                prompt: turns.length ? [{ role: 'user', content: rawPrompt }, ...turns] : rawPrompt,
                systemPrompt: instruction,
                responseLength,
            })),
        };
    }

    if (isProfileBuilder()) {
        const ctx = getContext();
        const conn = resolveSummaryConnection(ctx);
        const wholeChat = builder === prompt_builders.CONNECTION_PROFILE_CLASSIC;
        const { messages, lastUsedIndex } = await buildSummaryMessages(ctx, context, section, instruction, conn, wholeChat, includePrevious);
        if (lastUsedIndex === null || lastUsedIndex === -1) return null;
        return {
            index: lastUsedIndex,
            lock: false,
            send: async (turns) => removeReasoningFromString(String(await sendSummaryRequest(ctx, conn, [...messages, ...turns]) || '')),
        };
    }

    // Classic: core builds the whole prompt, so follow-up turns can't be real chat turns — fold them
    // into the quiet prompt as a transcript instead.
    return {
        index: null,
        lock: false,
        send: async (turns) => {
            const transcript = turns.map((turn) => (turn.role === 'assistant'
                ? `[Your previous reply]\n${turn.content}`
                : `[Feedback on that reply]\n${turn.content}`));
            return await generateQuietPrompt({
                quietPrompt: [instruction, ...transcript].join('\n\n'),
                skipWIAN: skipWIAN,
                responseLength,
            });
        },
    };
}

/**
 * Patch-mode conversation: parse the model's edit blocks, locate them in the stored summary and,
 * while some cannot be applied, tell the model which ones and why and let it re-emit just those
 * (up to `patchMaxRetries` extra turns). Edits that resolved in an earlier turn are kept.
 *
 * @param {{send: (turns: object[]) => Promise<string>}} job Prepared request
 * @param {string} original Stored summary the edits target
 * @param {string} firstResponse The model's first reply
 * @param {string} label Section label, for progress toasts
 * @returns {Promise<{edits: object[], failed: object[], errors: string[]}>} Resolved edits plus
 *   whatever still could not be applied when the retries ran out
 */
async function negotiatePatch(job, original, firstResponse, label) {
    const maxRetries = Math.max(0, Number(settings().patchMaxRetries) || 0);
    const turns = [];
    let accepted = [];
    let failed = [];
    let errors = [];
    let response = firstResponse;

    for (let attempt = 0; ; attempt++) {
        const parsed = parseEdits(response);
        const located = locateEdits(original, parsed.edits, accepted);
        accepted = located.rewrite ? located.resolved : [...accepted, ...located.resolved];
        failed = located.failed;
        errors = parsed.errors;

        // A reply with neither edit blocks nor NO_CHANGES ignored the format altogether.
        const offFormat = !parsed.edits.length && !parsed.noChanges && !errors.length;
        if (offFormat) errors = ['No edit blocks were found in the reply.'];
        if (!failed.length && !errors.length) break;
        if (attempt >= maxRetries) break;

        console.log(`Tech-Summarize: ${failed.length + errors.length} edit problem(s) for ${label}, asking the model to fix them (retry ${attempt + 1}/${maxRetries})`);
        turns.push(
            { role: 'assistant', content: response },
            { role: 'user', content: describeFailures(failed, offFormat ? [] : errors) },
        );
        response = await job.send(turns);
        if (!response) break;
    }

    return { edits: accepted, failed, errors };
}

/**
 * Summarize a single section with the selected prompt builder and store the result.
 *
 * Two optional stages sit between the model and storage:
 *  - patch mode (`patchMode`): the model returns edit blocks against the stored summary instead of
 *    rewriting it (see {@link negotiatePatch}). Needs an existing summary; the first summary of a
 *    section is always a plain rewrite.
 *  - review (`reviewChanges`): the proposed result is shown as a diff and stored only on approval.
 *
 * @returns {Promise<string|null|undefined>} The stored summary, or a falsy value when nothing was stored
 */
async function summarizeSectionMain(context, section, force, skipWIAN) {
    const label = defaultSectionLabels[section] || section;

    const sectionPrompt = getSectionPrompt(section);
    if (!sectionPrompt) {
        console.debug(`Summarization prompt for section "${section}" is empty. Skipping.`);
        return;
    }

    // The profile builder sends its own messages, so macros must be resolved here; the other
    // builders hand the prompt to core, which resolves them. Substitution happens before the stored
    // summary is spliced in, so braces inside the summary are never touched.
    const substitute = (text) => {
        const ctx = getContext();
        return isProfileBuilder() && typeof ctx.substituteParams === 'function' ? String(ctx.substituteParams(text)) : text;
    };

    const original = getLatestMemoryFromChat(context.chat)[section] || '';
    const patchPrompt = settings().patchPrompt || defaultPatchPrompt;
    const usePatch = Boolean(settings().patchMode && original.trim() && patchPrompt);
    const instruction = usePatch
        ? composePatchInstruction(substitute(sectionPrompt), substitute(patchPrompt), original)
        : substitute(sectionPrompt);

    console.log(`Sending summary prompt for section: ${section}${usePatch ? ' (patch mode)' : ''}`);
    let proposal;
    let index = null;
    let locked = false;
    let windowNote = '';

    try {
        const job = await prepareSummaryJob(context, section, instruction, skipWIAN, !usePatch);
        if (!job) {
            if (force) {
                toastr.info('To try again, remove the latest summary.', `No messages found to summarize (${label})`);
            }
            return null;
        }
        index = job.index;
        // Say which messages this run covers: the one thing that is otherwise invisible, and the
        // first thing to check when the pointer lands somewhere unexpected.
        const from = getIndexOfLatestChatSummary(context.chat, section) + 1;
        const stored = index ?? context.chat.length - 2;
        windowNote = isIncrementalBuilder()
            ? `Messages #${from} to #${stored} were read; the pointer moves to #${stored}.`
            : `This builder re-reads the chat on every run and stores the result at the newest message (#${stored}); the pointer is not used.`;
        console.log(`Tech-Summarize: ${label}: ${windowNote}`);
        if (job.lock) {
            deactivateSendButtons();
            locked = true;
        }

        const response = await job.send([]);
        if (!response) {
            console.warn(`Empty summary received for section: ${section}`);
            return;
        }

        if (usePatch) {
            const patch = await negotiatePatch(job, original, response, label);
            proposal = { ...patch, text: applyEdits(original, patch.edits) };
        } else {
            const changed = response.trim() !== original.trim();
            proposal = {
                text: response,
                edits: changed ? [{ type: 'rewrite', start: 0, end: original.length, oldText: original, newText: response, fuzzy: false }] : [],
                failed: [],
                errors: [],
            };
        }
    } catch (error) {
        // A failed profile request skips this section but lets "Summarize All" carry on with the
        // rest; the other builders share the main connection, so their errors abort the run.
        if (!isProfileBuilder()) throw error;
        toastr.error(String(error?.message || error), 'Summary request failed');
        console.error('Tech-Summarize: connection-profile request failed:', error);
        return null;
    } finally {
        if (locked) activateSendButtons();
    }

    if (isContextChanged(context)) {
        return;
    }

    const problems = proposal.failed.length + proposal.errors.length;
    if (!proposal.edits.length && problems) {
        // Nothing usable came back. Store nothing, so the same messages are retried next run.
        toastr.error(`None of the model's edits could be applied (${problems} problem${problems === 1 ? '' : 's'}). The summary was left untouched.`, `Patch failed (${label})`);
        console.warn('Tech-Summarize: patch failed', proposal.failed, proposal.errors);
        return null;
    }

    let finalText = proposal.text;
    if (settings().reviewChanges && (proposal.edits.length || problems)) {
        finalText = await reviewProposal(section, original, proposal, {
            hint: `${windowNote} Apply stores the result below. Discard keeps the current summary and leaves the pointer where it was.`,
        });
        if (finalText === null) {
            toastr.info('The summary was left untouched.', `Changes discarded (${label})`);
            return null;
        }
        if (isContextChanged(context)) {
            return;
        }
    } else if (problems) {
        toastr.warning(`${problems} of the model's edits could not be applied and were skipped.`, `Partial patch (${label})`);
        console.warn('Tech-Summarize: partial patch', proposal.failed, proposal.errors);
    } else if (usePatch && !proposal.edits.length) {
        toastr.info('The model found nothing to update.', `No changes (${label})`);
    }

    // The anchor message may be gone if the chat was trimmed while the review was open.
    if (index !== null && !context.chat[index]) index = null;

    // Storing the summary under the section's own key at the window-end index doubles as its
    // per-section anchor: the next Raw/Profile run resumes after the newest message defining this
    // section (see getIndexOfLatestChatSummary). This runs even when the text is unchanged — the
    // messages were still read, and without the new anchor they would be re-read forever.
    setSectionContent(section, finalText, true, index);
    return finalText;
}

// --- Review ---

/**
 * Show the proposed summary as a diff and wait for a decision.
 *
 * Each edit gets its own checkbox (edits are resolved against the original text independently, so
 * any subset applies cleanly); the result box shows what will be stored and can be hand-edited
 * before applying. Edits the model never managed to make applicable are listed, greyed out.
 *
 * Listeners here are bound on the popup's own short-lived DOM, not the settings panel, so the
 * "bind only in setupListeners()" rule (which exists for the popout clone) doesn't apply.
 *
 * @param {string} section Section name
 * @param {string} original Stored summary
 * @param {{edits: object[], failed: object[], errors: string[]}} proposal Proposed changes. An edit
 *   may carry a `label` to show instead of its line number.
 * @param {{title?: string, hint?: string}} options Popup wording, for callers other than a summarize run
 * @returns {Promise<string|null>} Text to store, or null when discarded
 */
async function reviewProposal(section, original, proposal, options = {}) {
    const label = defaultSectionLabels[section] || section;
    const edits = proposal.edits;
    const root = $('<div class="ts_review"></div>');
    root.append($('<h3></h3>').text(options.title || `Review changes: ${label}`));

    const counts = [`${edits.length} edit${edits.length === 1 ? '' : 's'}`];
    const problems = proposal.failed.length + proposal.errors.length;
    if (problems) counts.push(`${problems} could not be applied`);
    root.append($('<div class="ts_review_hint"></div>').text(
        `${counts.join(' · ')}. ${options.hint || 'Apply stores the result below and marks the summarized messages as done. Discard keeps the current summary, and the same messages are summarized again next time.'}`));

    const list = $('<div class="ts_review_edits"></div>').appendTo(root);
    edits.forEach((edit, i) => {
        const preview = editPreview(original, edit);
        const kind = edit.label || (edit.type === 'rewrite' ? 'full rewrite' : edit.type === 'append' ? 'append' : `line ${preview.line}`);
        const card = $('<div class="ts_review_edit"></div>');
        const head = $('<label class="checkbox_label ts_review_edit_head"></label>');
        head.append($('<input type="checkbox" class="ts_review_toggle" checked />').attr('data-index', i));
        head.append($('<span></span>').text(`Edit ${i + 1} · ${kind}${edit.fuzzy ? ' · approximate match' : ''}`));
        // renderDiffHtml escapes all text itself.
        card.append(head).append(renderDiffHtml(preview.oldText, preview.newText));
        list.append(card);
    });

    proposal.failed.forEach((failure) => {
        const why = failure.reason === 'not-found' ? 'text not found in the summary'
            : failure.reason === 'ambiguous' ? `text matches ${failure.count} places`
                : 'overlaps another edit';
        const card = $('<div class="ts_review_edit ts_review_failed"></div>');
        card.append($('<div class="ts_review_edit_head"></div>').text(`Not applied · ${why}`));
        card.append(renderDiffHtml(failure.edit.search, failure.edit.replace));
        list.append(card);
    });
    proposal.errors.forEach((error) => {
        list.append($('<div class="ts_review_edit ts_review_failed"></div>')
            .append($('<div class="ts_review_edit_head"></div>').text(`Not applied · ${error}`)));
    });

    const resultBox = $('<textarea class="text_pole textarea_compact ts_review_result" rows="8"></textarea>');
    root.append($('<details class="ts_review_details"></details>')
        .append('<summary>Result (editable)</summary>')
        .append(resultBox));

    let result = applyEdits(original, edits);
    resultBox.val(result);
    resultBox.on('input', () => { result = String(resultBox.val()); });
    root.on('input', '.ts_review_toggle', () => {
        const chosen = edits.filter((_, i) => root.find(`.ts_review_toggle[data-index="${i}"]`).prop('checked'));
        result = applyEdits(original, chosen);
        resultBox.val(result);
    });

    const answer = await callGenericPopup(root, POPUP_TYPE.CONFIRM, '', {
        okButton: 'Apply',
        cancelButton: 'Discard',
        wide: true,
        large: true,
        allowVerticalScrolling: true,
        leftAlign: true,
    });
    return answer === POPUP_RESULT.AFFIRMATIVE ? result : null;
}

// --- Compact older days (events log) ---

// Chat-metadata key holding this extension's per-chat state.
const METADATA_KEY = 'tech_summarize';
// A day is left alone when condensing it would keep more than this share of its words: the saving
// is too small to justify a lossy rewrite. With the defaults that means days under ~330 words.
const COMPACT_MIN_SAVING_SHARE = 0.45;

const countWords = (text) => String(text ?? '').split(/\s+/).filter(Boolean).length;

/** Word budget for condensing a day of `words` words: the ratio, never below the floor. */
function compactTargetWords(words) {
    const ratio = Math.max(5, Math.min(90, Number(settings().compactRatio) || 33)) / 100;
    const floor = Math.max(30, Number(settings().compactFloorWords) || 150);
    return Math.round(Math.max(floor, words * ratio));
}
// A day counts as already condensed while it is no longer than its digest was, plus this slack
// (a later correction may add a sentence).
const COMPACT_GROWTH_SLACK = 1.3;

/**
 * Whether a day's text is the digest recorded for its heading, allowing for a later correction to
 * it (so not an exact match; the hash check covers that).
 *
 * The record keeps the length of both the digest and the original it replaced, and the text must
 * be closer to the digest's. Comparing against the digest's length alone was a bug: when a digest
 * came out about as long as its original, the original itself (pasted back, or brought back with
 * "restore previous") passed as "already condensed" and could never be compacted again. Records
 * written before this fix hold a bare number with no original length; they are ignored.
 *
 * @param {string} body Current text of the day
 * @param {{digest: number, original: number}|number|undefined} record Record for the day's heading
 */
function looksLikeRecordedDigest(body, record) {
    if (!record || typeof record !== 'object') return false;
    const digest = Number(record.digest) || 0;
    const original = Number(record.original) || 0;
    if (!digest || !original) return false;
    return body.length <= digest * COMPACT_GROWTH_SLACK
        && Math.abs(body.length - digest) < Math.abs(body.length - original);
}

let compacting = false;

/** This extension's slot in the current chat's metadata, created on demand. Null if unavailable. */
function getChatState() {
    const metadata = getContext()?.chatMetadata;
    if (!metadata || typeof metadata !== 'object') return null;
    if (!metadata[METADATA_KEY] || typeof metadata[METADATA_KEY] !== 'object') metadata[METADATA_KEY] = {};
    return metadata[METADATA_KEY];
}

function saveChatState() {
    try {
        getContext()?.saveMetadataDebounced?.();
    } catch (error) {
        console.warn('Tech-Summarize: failed to save chat metadata:', error);
    }
}

/**
 * One request outside the summarize flow: no chat history, no character card, just an instruction
 * and its input. Goes through the summary connection profile when a profile builder is selected,
 * otherwise through the main API.
 *
 * The instruction travels as the system message and the input as the user turn, so a batch of
 * requests sharing one instruction starts with an identical prefix that a backend can reuse.
 */
async function sendStandaloneRequest(instruction, input) {
    if (isProfileBuilder()) {
        const ctx = getContext();
        const conn = resolveSummaryConnection(ctx);
        const messages = [{ role: 'system', content: instruction }, { role: 'user', content: input }];
        return removeReasoningFromString(String(await sendSummaryRequest(ctx, conn, messages) || ''));
    }
    return removeReasoningFromString(await generateRaw({ prompt: input, systemPrompt: instruction, responseLength: settings().overrideResponseLength }));
}

/**
 * Condense the older days of the Events & Plot log, keeping the most recent `compactKeepDays` in
 * full detail.
 *
 * The model never has to quote the old text: the log is split on its day headings here, each old
 * day is sent on its own and answered with just its digest, and the replacement ranges are built
 * locally. That keeps every request small and removes the SEARCH-matching failure mode entirely.
 * The result always goes through the review popup (one checkbox per day) because the operation is
 * lossy, whatever the "review" setting says.
 *
 * Days already condensed are recorded per chat and skipped next time. Size cannot tell a digest
 * from an original (a 450-word digest looks like a 450-word day), so the record is the only thing
 * that stops a digest being condensed again; it is kept two ways, by heading and digest length
 * (survives a later correction to the digest) and by a hash of the digest text (survives the model
 * renaming the heading).
 * The text is stored in place on the section's current anchor message: compacting reads no new
 * chat messages, so it must not move the window. The pre-compaction log is kept in chat metadata
 * (`precompact`) for {@link undoCompact}.
 */
async function compactOlderDays() {
    if (compacting) return;
    const section = 'body';
    const context = getContext();
    const original = settings().sections[section].content || '';
    const keep = Math.max(0, Number(settings().compactKeepDays) || 0);
    const days = splitLogDays(original);
    const state = getChatState();
    const done = state?.compacted && typeof state.compacted === 'object' ? state.compacted : {};

    const digestHashes = new Set(Array.isArray(state?.digests) ? state.digests : []);
    const targets = days.slice(0, Math.max(0, days.length - keep)).filter((day) => {
        const words = countWords(day.body);
        if (compactTargetWords(words) > words * COMPACT_MIN_SAVING_SHARE) return false;
        if (digestHashes.has(hashPrompt(day.body))) return false;
        return !looksLikeRecordedDigest(day.body, done[day.heading]);
    });

    if (!targets.length) {
        toastr.info(days.length
            ? `Nothing to compact: ${days.length} day(s) in the log, the last ${keep} are kept in full and the rest are short or already condensed.`
            : 'No day headings were found in the Events & Plot log.', 'Compact older days');
        return;
    }

    const template = settings().compactPrompt || defaultCompactPrompt;
    const edits = [];
    const errors = [];
    let toast = jQuery();
    compacting = true;
    try {
        for (const [i, day] of targets.entries()) {
            toastr.clear(toast);
            toast = toastr.info(`Day ${i + 1} of ${targets.length}: ${day.heading}`, 'Compacting older days', { timeOut: 0, extendedTimeOut: 0 });
            try {
                const words = countWords(day.body);
                const target = compactTargetWords(words);
                // The per-day target goes with the day, not in the instruction, so the instruction
                // is byte-identical across the batch. Custom prompts may still use the placeholders
                // ({{max_words}} is the name the first default prompt used).
                const instruction = template.replace(/\{\{(?:target_words|max_words)\}\}/g, String(target));
                const input = `<day heading="${day.heading}">\n${day.body}\n</day>\n\nTarget length: about ${target} words.`;
                const digest = (await sendStandaloneRequest(instruction, input)).trim();
                if (!digest) {
                    errors.push(`${day.heading}: empty reply`);
                } else if (digest.length >= day.body.length) {
                    errors.push(`${day.heading}: the digest came back longer than the original`);
                } else {
                    edits.push({ type: 'replace', start: day.start, end: day.end, oldText: day.body, newText: digest, fuzzy: false, label: `${day.heading} · ${words} → ${countWords(digest)} words`, heading: day.heading });
                }
            } catch (error) {
                console.error('Tech-Summarize: compact request failed:', error);
                errors.push(`${day.heading}: ${error?.message || error}`);
            }
            if (isContextChanged(context)) return;
        }
    } finally {
        compacting = false;
        toastr.clear(toast);
    }

    if (!edits.length) {
        toastr.error(errors.join('\n') || 'No digest was produced.', 'Compact older days failed');
        return;
    }

    const saved = edits.reduce((sum, edit) => sum + edit.oldText.length - edit.newText.length, 0);
    const finalText = await reviewProposal(section, original, { edits, failed: [], errors }, {
        title: 'Compact older days: Events & Plot',
        hint: `Condensing these days removes about ${saved.toLocaleString()} of ${original.length.toLocaleString()} characters. This is lossy: untick any day you want to keep in full. Apply replaces the log; the previous version is kept for one undo.`,
    });
    if (finalText === null || isContextChanged(context)) return;
    if ((settings().sections[section].content || '') !== original) {
        toastr.warning('The Events & Plot summary changed while the review was open. Nothing was applied; run it again.', 'Compact older days');
        return;
    }

    if (state) {
        state.precompact = { body: original, compacted: { ...done }, digests: [...digestHashes], at: Date.now() };
        // Record the digest length of every day that ended up condensed in the stored text, so the
        // next run skips it. A day the user unticked still reads as its original and is offered again.
        const after = new Map(splitLogDays(finalText).map((day) => [day.heading, day.body]));
        state.compacted = { ...done };
        for (const edit of edits) {
            if (after.get(edit.heading) === edit.newText) {
                state.compacted[edit.heading] = { digest: edit.newText.length, original: edit.oldText.length };
                digestHashes.add(hashPrompt(edit.newText));
            }
        }
        state.digests = [...digestHashes];
        saveChatState();
    }

    const anchor = getIndexOfLatestChatSummary(context.chat, section);
    setSectionContent(section, finalText, true, anchor >= 0 ? anchor : null);
    toastr.success(`${original.length.toLocaleString()} → ${finalText.length.toLocaleString()} characters. Click here to undo.`, 'Older days compacted', {
        timeOut: 30000,
        extendedTimeOut: 10000,
        onclick: undoCompact,
    });
}

/** Put back the Events & Plot log saved by the last {@link compactOlderDays} in this chat. */
function undoCompact() {
    const section = 'body';
    const state = getChatState();
    const backup = state?.precompact?.body;
    if (typeof backup !== 'string') {
        toastr.info('There is no compaction to undo in this chat.', 'Compact older days');
        return;
    }
    const context = getContext();
    const anchor = getIndexOfLatestChatSummary(context.chat, section);
    setSectionContent(section, backup, true, anchor >= 0 ? anchor : null);
    // Put the record of condensed days back to what it was before that run, so days condensed by
    // earlier runs stay marked.
    state.compacted = state.precompact.compacted && typeof state.precompact.compacted === 'object' ? state.precompact.compacted : {};
    state.digests = Array.isArray(state.precompact.digests) ? state.precompact.digests : [];
    delete state.precompact;
    saveChatState();
    toastr.success('The Events & Plot log from before the last compaction was restored.', 'Compact older days');
}

// Separates the overlap (already summarized, re-sent for context) from the new messages.
const OVERLAP_MARKER = '[The messages above are already covered by the summary and are repeated only as context. The messages below are new.]';

/**
 * Where an incremental window starts when the overlap is applied: `overlapMessages` real messages
 * before the first unsummarized one, never before the start of the chat.
 * @param {Array} chat Chat messages
 * @param {number} firstNew Index of the first unsummarized message
 * @returns {number} Index to start filling from (equals `firstNew` when there is no overlap)
 */
function getOverlapStart(chat, firstNew) {
    let remaining = Math.max(0, Number(settings().overlapMessages) || 0);
    let index = Math.min(firstNew, chat.length);
    while (remaining > 0 && index > 0) {
        index--;
        const message = chat[index];
        if (message && !message.is_system && message.mes) remaining--;
    }
    return Math.min(index, firstNew);
}

/**
 * Get the raw summarization prompt from the chat context.
 * @param {boolean} includePrevious Prepend the section's previous summary to the prompt
 */
async function getRawSummaryPrompt(context, prompt, section, includePrevious = true) {
    function getMemoryString(includeSystem) {
        const delimiter = '\n\n';
        const stringBuilder = [];
        const bufferString = chatBuffer.slice().join(delimiter);

        if (includeSystem) {
            stringBuilder.push(prompt);
        }

        if (latestSectionSummary) {
            stringBuilder.push(latestSectionSummary);
        }

        stringBuilder.push(bufferString);

        return stringBuilder.join(delimiter).trim();
    }

    const chat = context.chat.slice();
    const latestMemory = getLatestMemoryFromChat(chat);
    // In patch mode the prompt already embeds the stored summary, so it isn't repeated here.
    const latestSectionSummary = includePrevious ? (latestMemory[section] || '') : '';
    const latestSummaryIndex = getIndexOfLatestChatSummary(chat, section);
    chat.pop();
    const chatBuffer = [];
    const PADDING = 64;
    const PROMPT_SIZE = await getSourceContextSize();
    let latestUsedMessage = null;

    // The window may start a few messages before the first unsummarized one (the overlap). If the
    // overlap leaves no room for any new message, fill again without it.
    const firstNew = latestSummaryIndex + 1;
    const overlapStart = getOverlapStart(chat, firstNew);
    for (const start of overlapStart < firstNew ? [overlapStart, firstNew] : [firstNew]) {
        chatBuffer.length = 0;
        let newCount = 0;
        let marked = false;

        for (let index = start; index < chat.length; index++) {
            const message = chat[index];

            if (!message) break;
            if (message.is_system || !message.mes) continue;

            // Only when overlap messages actually precede this first new one.
            if (index >= firstNew && !marked) {
                if (chatBuffer.length) chatBuffer.push(OVERLAP_MARKER);
                marked = true;
            }

            const entry = `${message.name}:\n${message.mes}`;
            chatBuffer.push(entry);

            const tokens = await countSourceTokens(getMemoryString(true), PADDING);

            if (tokens > PROMPT_SIZE) {
                chatBuffer.pop();
                break;
            }

            // Overlap messages are context only: they neither move the anchor nor count toward
            // the per-request limit.
            if (index < firstNew) continue;
            latestUsedMessage = message;
            newCount++;

            if (settings().maxMessagesPerRequest > 0 && newCount >= settings().maxMessagesPerRequest) {
                break;
            }
        }

        if (latestUsedMessage) break;
    }

    const lastUsedIndex = context.chat.indexOf(latestUsedMessage);
    const rawPrompt = getMemoryString(false);
    return { rawPrompt, lastUsedIndex };
}

// --- Connection-profile prompt builder ---

// Tokens kept free on top of the reserved response so we never butt right up against the limit.
const CONTEXT_SAFETY_MARGIN = 256;
// Rough per-message token overhead (role wrapper) when budgeting history.
const PER_MESSAGE_OVERHEAD = 4;
// Cap on how many recent messages are scanned for World Info activation (perf guard).
const WORLD_INFO_SCAN_CAP = 100;
// Extension prompt key under which core stores the Author's Note (floating prompt).
const AUTHORS_NOTE_KEY = '2_floating_prompt';

/**
 * Resolves a connection profile id by name. "current" => the active profile.
 */
function getProfileIdByName(ctx, name) {
    const cm = ctx?.extensionSettings?.connectionManager;
    if (!cm) return null;
    if (name === 'current') return cm.selectedProfile;
    const p = cm.profiles?.find((x) => x.name === name);
    return p ? p.id : null;
}

/**
 * Resolves a connection profile object by name. "current" => the active profile.
 */
function resolveProfileByName(ctx, name) {
    const cm = ctx?.extensionSettings?.connectionManager;
    if (!cm || !Array.isArray(cm.profiles)) return null;
    if (name === 'current') return cm.profiles.find((p) => p.id === cm.selectedProfile) ?? null;
    return cm.profiles.find((p) => p.name === name) ?? null;
}

/** Max output tokens a completion preset defines (openai_max_tokens for CC, genamt for textgen). */
function resolvePresetMaxTokens(ctx, profile, presetName) {
    if (!presetName) return null;
    try {
        const isCc = profile?.mode === 'cc';
        const preset = ctx.getPresetManager(isCc ? 'openai' : 'textgenerationwebui')?.getCompletionPresetByName?.(presetName);
        if (!preset) return null;
        const max = isCc ? preset.openai_max_tokens : preset.genamt;
        return typeof max === 'number' && max > 0 ? max : null;
    } catch (error) {
        console.warn('Tech-Summarize: could not resolve preset max tokens:', error);
        return null;
    }
}

/** Context size a completion preset defines (openai_max_context for CC, max_context for textgen). */
function resolvePresetMaxContext(ctx, profile, presetName) {
    if (!presetName) return null;
    try {
        const isCc = profile?.mode === 'cc';
        const preset = ctx.getPresetManager(isCc ? 'openai' : 'textgenerationwebui')?.getCompletionPresetByName?.(presetName);
        if (!preset) return null;
        const size = isCc ? preset.openai_max_context : preset.max_context;
        return typeof size === 'number' && size > 0 ? size : null;
    } catch (error) {
        console.warn('Tech-Summarize: could not resolve preset max context:', error);
        return null;
    }
}

/**
 * Resolves the summarizer's connection: profile, preset, and the token budgets used to compose the
 * prompt — the response reservation and the total context size (explicit override, else the
 * preset's value, falling back to the app's current max context).
 */
function resolveSummaryConnection(ctx) {
    const profileId = getProfileIdByName(ctx, settings().connectionProfile);
    if (!profileId) throw new Error(`Summary connection profile not found: ${settings().connectionProfile}`);

    let profile = null;
    try {
        profile = ctx.ConnectionManagerRequestService?.getProfile?.(profileId) ?? null;
    } catch (error) {
        profile = null;
    }

    const usePreset = settings().completionPreset && settings().completionPreset !== 'current';
    const presetName = usePreset ? settings().completionPreset : profile?.preset;

    const responseTokens = settings().overrideResponseLength > 0
        ? Number(settings().overrideResponseLength)
        : (resolvePresetMaxTokens(ctx, profile, presetName) || 1024);

    const sizeOverride = Number(settings().connectionContextSize) || 0;
    const contextSize = sizeOverride > 0
        ? sizeOverride
        : (resolvePresetMaxContext(ctx, profile, presetName) || Number(ctx.maxContext) || 8192);

    return { profileId, profile, presetName, usePreset, responseTokens, contextSize };
}

/**
 * Scans recent chat for active World Info / lorebook entries (dry run, emits no events) so the
 * summarizer sees the same lore the roleplay does. Returns "" if unavailable.
 */
async function getActiveWorldInfo(ctx, context, contextSize) {
    try {
        if (typeof ctx.getWorldInfoPrompt !== 'function') return '';
        const messages = context.chat
            .filter((c) => !c.is_system && c.mes)
            .slice(-WORLD_INFO_SCAN_CAP)
            .map((c) => `${c.name}: ${String(c.mes || '').trim()}`);
        if (messages.length === 0) return '';
        const chatForWI = messages.slice().reverse(); // getWorldInfoPrompt expects most-recent-first
        const maxContext = Number(contextSize) || Number(ctx.maxContext) || 8192;
        const { worldInfoString } = await ctx.getWorldInfoPrompt(chatForWI, maxContext, true);
        return String(worldInfoString || '').trim();
    } catch (error) {
        console.warn('Tech-Summarize: failed to gather world info:', error);
        return '';
    }
}

/**
 * Reads the Author's Note from core's floating-prompt extension entry. Returns null when empty.
 * Carries position/depth/role so the builder can honor where the note normally sits.
 */
function getAuthorsNote(ctx) {
    try {
        const entry = ctx.extensionPrompts?.[AUTHORS_NOTE_KEY];
        const raw = String(entry?.value ?? '').trim();
        if (!raw) return null;
        const substituted = typeof ctx.substituteParams === 'function' ? String(ctx.substituteParams(raw)) : raw;
        const text = substituted.replace(/\r/g, '').trim();
        if (!text) return null;
        const roleNames = { 0: 'system', 1: 'user', 2: 'assistant' };
        return {
            text,
            position: Number(entry.position ?? extension_prompt_types.IN_CHAT),
            depth: Math.max(0, Number(entry.depth) || 0),
            role: roleNames[Number(entry.role)] || 'system',
        };
    } catch (error) {
        console.warn('Tech-Summarize: failed to read author\'s note:', error);
        return null;
    }
}

/**
 * Builds the system prompt for the connection-profile builder as labeled sections, in this order:
 *   ### Author's Note              (when positioned before the prompt; skipped when "No WI/AN" is on)
 *   ### Character card             (description + personality + scenario)
 *   ### Player character: <name>   (always shown; persona description if present)
 *   ### Author's Note              (when positioned in-prompt; skipped when "No WI/AN" is on)
 *   <world_info>…</world_info>     (active lorebook entries; skipped when "No WI/AN" is on)
 *   ### Previous summary           (this section's latest stored summary, if any)
 * In-chat positioned notes are handled by buildSummaryMessages instead.
 * Macros like {{user}} / {{char}} are resolved via substituteParams.
 */
async function buildSummarySystemPrompt(ctx, context, previousSummary, contextSize, authorsNote) {
    const sub = (value) => {
        const s = String(value ?? '').replace(/\r/g, '');
        try {
            return typeof ctx.substituteParams === 'function' ? String(ctx.substituteParams(s)) : s;
        } catch (error) {
            return s;
        }
    };

    const sections = [];

    try {
        const char = ctx.characters && ctx.characterId != null ? ctx.characters[ctx.characterId] : null;
        if (char) {
            const card = sub([char.description, char.personality, char.scenario]
                .map((p) => String(p ?? '').trim())
                .filter(Boolean)
                .join('\n')).trim();
            if (card) sections.push(`### Character card\n${card}`);
        }

        const userName = sub('{{user}}').trim() || 'User';
        const persona = sub(ctx.getCharacterCardFields?.()?.persona ?? '').trim();
        sections.push(`### Player character: ${userName}${persona ? `\n${persona}` : ''}`);
    } catch (error) {
        console.warn('Tech-Summarize: failed to build system prompt sections:', error);
    }

    if (authorsNote) {
        const noteSection = `### Author's Note\n${authorsNote.text}`;
        if (authorsNote.position === extension_prompt_types.BEFORE_PROMPT) sections.unshift(noteSection);
        else if (authorsNote.position === extension_prompt_types.IN_PROMPT) sections.push(noteSection);
    }

    if (!settings().SkipWIAN) {
        const worldInfo = await getActiveWorldInfo(ctx, context, contextSize);
        // Tagged (not a ### heading) so prompts can point at it by name: the lore prompt tells the
        // model not to repeat what is inside <world_info>.
        if (worldInfo) sections.push(`<world_info>\n${worldInfo}\n</world_info>`);
    }

    const previous = String(previousSummary || '').trim();
    if (previous) sections.push(`### Previous summary\n${previous}`);

    return sections.join('\n\n').trim();
}

/**
 * Builds the summary chat-completion message array:
 * system (character card + player persona + author's note + world info + previous summary) + as many
 * chat messages as fit the context budget + the section's summarize prompt as the final message.
 * The summarize prompt ends the array as a USER turn: standard chat-completion backends always add
 * a generation prompt, so a trailing assistant message would render as a completed turn and the
 * model would emit an end token immediately (dies after 1 token).
 *
 * Two message-fill strategies:
 *  - incremental (default): forward-fill from the first unsummarized message, so each run consumes
 *    the OLDEST pending messages and the next run resumes where this one stopped.
 *  - wholeChat (Classic-style): fill the MOST RECENT messages that fit (backward from the end) and
 *    re-summarize the whole chat each run. The summary anchors at the newest message kept.
 *
 * @param {boolean} wholeChat Use the Classic-style whole-chat fill instead of the unsummarized window
 * @param {boolean} includePrevious Add the "Previous summary" system section (off in patch mode,
 *   where the instruction already embeds the stored summary)
 */
async function buildSummaryMessages(ctx, context, section, prompt, conn, wholeChat = false, includePrevious = true) {
    const latestMemory = getLatestMemoryFromChat(context.chat);
    const previousSummary = includePrevious ? (latestMemory[section] || '') : '';
    const authorsNote = settings().SkipWIAN ? null : getAuthorsNote(ctx);
    const system = await buildSummarySystemPrompt(ctx, context, previousSummary, conn.contextSize, authorsNote);
    const instruction = { role: 'user', content: prompt };

    // An in-chat positioned Author's Note rides along as a history message at its configured depth.
    const inChatNote = authorsNote && authorsNote.position === extension_prompt_types.IN_CHAT
        ? { role: authorsNote.role, content: `### Author's Note\n${authorsNote.text}` }
        : null;

    const budget = Math.max(0, conn.contextSize - conn.responseTokens - CONTEXT_SAFETY_MARGIN);
    let used = 0;
    if (system) used += await countSourceTokens(system) + PER_MESSAGE_OVERHEAD;
    used += await countSourceTokens(instruction.content) + PER_MESSAGE_OVERHEAD;
    if (inChatNote) used += await countSourceTokens(inChatNote.content) + PER_MESSAGE_OVERHEAD;

    // Exclude the latest message (mirrors the raw builder: the summary anchors at length - 2).
    const chat = context.chat.slice(0, -1);
    const included = [];
    let lastUsedIndex = -1;

    if (wholeChat) {
        // Classic-style: take the most recent messages that fit, walking backward from the end. The
        // newest message kept anchors the stored summary, and the whole chat is re-summarized each
        // run (no unsummarized-window tracking).
        for (let index = chat.length - 1; index >= 0; index--) {
            const message = chat[index];
            if (!message || message.is_system || !message.mes) continue;

            const content = `${message.name}:\n${message.mes}`;
            const cost = await countSourceTokens(content) + PER_MESSAGE_OVERHEAD;
            if (included.length > 0 && used + cost > budget) break;

            used += cost;
            included.unshift({ role: message.is_user ? 'user' : 'assistant', content });
            if (lastUsedIndex === -1) lastUsedIndex = index;

            if (settings().maxMessagesPerRequest > 0 && included.length >= settings().maxMessagesPerRequest) {
                break;
            }
        }
    } else {
        // Incremental: forward-fill from the first unsummarized message so the next run resumes after
        // the window this one stopped at.
        const latestSummaryIndex = getIndexOfLatestChatSummary(context.chat, section);
        let latestUsedMessage = null;
        // The window may start a few messages before the first unsummarized one (the overlap). If
        // the overlap leaves no room for any new message, fill again without it.
        const firstNew = latestSummaryIndex + 1;
        const overlapStart = getOverlapStart(chat, firstNew);
        const usedBeforeHistory = used;
        const markerCost = await countSourceTokens(OVERLAP_MARKER) + PER_MESSAGE_OVERHEAD;
        for (const start of overlapStart < firstNew ? [overlapStart, firstNew] : [firstNew]) {
            included.length = 0;
            used = usedBeforeHistory;
            let newCount = 0;
            let marked = false;

            for (let index = start; index < chat.length; index++) {
                const message = chat[index];
                if (!message) break;
                if (message.is_system || !message.mes) continue;

                const content = `${message.name}:\n${message.mes}`;
                let cost = await countSourceTokens(content) + PER_MESSAGE_OVERHEAD;
                // Only when overlap messages actually precede this first new one.
                const needsMarker = index >= firstNew && !marked && included.length > 0;
                if (needsMarker) cost += markerCost;
                if (used + cost > budget) break;

                if (needsMarker) included.push({ role: 'system', content: OVERLAP_MARKER });
                if (index >= firstNew) marked = true;
                used += cost;
                included.push({ role: message.is_user ? 'user' : 'assistant', content });

                // Overlap messages are context only: they neither move the anchor nor count toward
                // the per-request limit.
                if (index < firstNew) continue;
                latestUsedMessage = message;
                newCount++;

                if (settings().maxMessagesPerRequest > 0 && newCount >= settings().maxMessagesPerRequest) {
                    break;
                }
            }

            if (latestUsedMessage) break;
        }
        lastUsedIndex = context.chat.indexOf(latestUsedMessage);
    }

    const messages = [];
    if (system) messages.push({ role: 'system', content: system });
    messages.push(...included);
    if (inChatNote) {
        const floor = system ? 1 : 0;
        messages.splice(Math.max(floor, messages.length - authorsNote.depth), 0, inChatNote);
    }
    messages.push(instruction);
    return { messages, lastUsedIndex };
}

/** Sends the summary request via the configured profile + completion preset (non-streaming). */
async function sendSummaryRequest(ctx, conn, messages) {
    if (!ctx.ConnectionManagerRequestService) throw new Error('ConnectionManagerRequestService not available');

    // "current" => use the profile's own preset. Any other value => temporarily point the profile
    // at the chosen preset for this one request (core derives presetName from profile.preset).
    let overriddenProfile = null;
    let originalPreset;
    try {
        const profile = conn.profile ?? ctx.ConnectionManagerRequestService.getProfile(conn.profileId);
        if (conn.usePreset && profile) {
            overriddenProfile = profile;
            originalPreset = profile.preset;
            profile.preset = settings().completionPreset;
        }

        // Non-streaming: the summary isn't shown live, and a single response is marginally faster.
        // With stream:false, sendRequest returns ExtractedData (.content).
        const response = await ctx.ConnectionManagerRequestService.sendRequest(
            conn.profileId,
            messages,
            conn.responseTokens,
            { stream: false, extractData: true, includePreset: true },
        );

        // Guard the streaming shape too, in case a backend ignores the flag and hands back a
        // generator factory yielding cumulative { text }.
        if (typeof response === 'function') {
            let text = '';
            for await (const chunk of response()) {
                if (chunk && typeof chunk.text === 'string') text = chunk.text;
            }
            return text;
        }
        return response?.content ?? '';
    } finally {
        if (overriddenProfile) overriddenProfile.preset = originalPreset;
    }
}

// --- Slash command callback ---

async function summarizeCallback(args, text) {
    text = text.trim();

    if (!text) {
        const quiet = isTrueBoolean(args.quiet);
        const section = args.section;
        if (section && summarySections.includes(section)) {
            return await forceSummarizeSection(section, quiet);
        }
        return await forceSummarizeChat(quiet);
    }

    try {
        // Use body section prompt as default for raw text summarization
        const prompt = args.prompt || getSectionPrompt('body');
        return removeReasoningFromString(await generateRaw({ prompt: text, systemPrompt: prompt, responseLength: settings().overrideResponseLength }));
    } catch (error) {
        toastr.error(String(error), 'Failed to summarize text');
        console.log(error);
        return '';
    }
}

// --- Popout ---

function doPopout(e) {
    const target = e.target;
    if ($('#tsExtensionPopout').length === 0) {
        console.debug('did not see popout yet, creating');
        const originalHTMLClone = $(target).parent().parent().parent().find('.inline-drawer-content').html();
        const originalElement = $(target).parent().parent().parent().find('.inline-drawer-content');
        const template = $('#zoomed_avatar_template').html();
        const controlBarHtml = `<div class="panelControlBar flex-container">
        <div id="tsExtensionPopoutheader" class="fa-solid fa-grip drag-grabber hoverglow"></div>
        <div id="tsExtensionPopoutClose" class="fa-solid fa-circle-xmark hoverglow dragClose"></div>
    </div>`;
        const newElement = $(template);
        newElement.attr('id', 'tsExtensionPopout')
            .css('opacity', 0)
            .removeClass('zoomed_avatar')
            .addClass('draggable')
            .empty();
        // Copy section contents before emptying
        const prevContents = {};
        for (const section of summarySections) {
            prevContents[section] = $(`#ts_section_content_${section}`).val() || '';
        }
        originalElement.empty();
        originalElement.html('<div class="flex-container alignitemscenter justifyCenter wide100p"><small>Currently popped out</small></div>');
        newElement.append(controlBarHtml).append(originalHTMLClone);
        $('#movingDivs').append(newElement);
        newElement.transition({ opacity: 1, duration: animation_duration, easing: animation_easing });
        $('#tsExtensionDrawerContents').addClass('scrollableInnerFull');
        // Restore section contents into popout
        for (const section of summarySections) {
            $(`#ts_section_content_${section}`).val(prevContents[section]);
        }
        setupListeners();
        loadSettings();
        loadMovingUIState();

        dragElement(newElement);

        $('#tsExtensionPopoutClose').off('click').on('click', function () {
            $('#tsExtensionDrawerContents').removeClass('scrollableInnerFull');
            const popoutHTML = $('#tsExtensionDrawerContents');
            $('#tsExtensionPopout').fadeOut(animation_duration, () => {
                originalElement.empty();
                originalElement.append(popoutHTML);
                $('#tsExtensionPopout').remove();
            });
            loadSettings();
        });
    } else {
        console.debug('saw existing popout, removing');
        $('#tsExtensionPopout').fadeOut(animation_duration, () => { $('#tsExtensionPopoutClose').trigger('click'); });
    }
}

// --- Setup listeners ---

function setupListeners() {
    // Global controls
    $('#ts_skipWIAN').off('input').on('input', onSkipWIANInput);
    $('#ts_template').off('input').on('input', onTemplateInput);
    $('#ts_depth').off('input').on('input', onDepthInput);
    $('#ts_role').off('input').on('input', onRoleInput);
    $('input[name="ts_position"]').off('change').on('change', onPositionChange);
    $('#ts_prompt_builder_default').off('input').on('input', onPromptBuilderInput);
    $('#ts_prompt_builder_raw_blocking').off('input').on('input', onPromptBuilderInput);
    $('#ts_prompt_builder_raw_non_blocking').off('input').on('input', onPromptBuilderInput);
    $('#ts_prompt_builder_profile').off('input').on('input', onPromptBuilderInput);
    $('#ts_prompt_builder_profile_classic').off('input').on('input', onPromptBuilderInput);
    $('#ts_connection_profile').off('change').on('change', onConnectionProfileChange);
    $('#ts_completion_preset').off('change').on('change', onCompletionPresetChange);
    $('#ts_connection_context').off('input').on('input', onConnectionContextInput);
    $('#ts_override_response_length').off('input').on('input', onOverrideResponseLengthInput);
    $('#ts_max_messages_per_request').off('input').on('input', onMaxMessagesPerRequestInput);
    $('#ts_overlap_messages').off('input').on('input', onOverlapMessagesInput);
    $('#ts_include_wi_scan').off('input').on('input', onIncludeWIScanInput);
    $('#ts_patch_mode').off('input').on('input', onPatchModeInput);
    $('#ts_review_changes').off('input').on('input', onReviewChangesInput);
    $('#ts_patch_max_retries').off('input').on('input', onPatchMaxRetriesInput);
    $('#ts_patch_prompt').off('input').on('input', onPatchPromptInput);
    $('#ts_patch_prompt_restore').off('click').on('click', () => $('#ts_patch_prompt').val(defaultPatchPrompt).trigger('input'));
    $('#ts_compact_keep_days').off('input').on('input', onCompactKeepDaysInput);
    $('#ts_compact_ratio, #ts_compact_floor_words').off('input').on('input', onCompactSizeInput);
    $('#ts_compact_prompt').off('input').on('input', onCompactPromptInput);
    $('#ts_compact_prompt_restore').off('click').on('click', () => $('#ts_compact_prompt').val(defaultCompactPrompt).trigger('input'));
    $('#ts_compact_body').off('click').on('click', () => compactOlderDays());
    $('#ts_force_summarize_all').off('click').on('click', () => forceSummarizeChat(false));
    $('#ts_reset_prompts').off('click').on('click', onResetPromptsClick);
    $('#tsSettingsBlockToggle').off('click').on('click', function () {
        // Refresh the connection lists each time the panel opens, in case profiles changed.
        populateConnectionProfiles();
        populateCompletionPresets();
        $('#tsSettingsBlock').slideToggle(200, 'swing');
    });

    // Per-section controls
    for (const section of summarySections) {
        $(`#ts_section_content_${section}`).off('input').on('input', () => onSectionContentInput(section));
        // 'change', not 'input': the pointer moves when the field is committed, not on every keystroke.
        $(`#ts_section_anchor_${section}`).off('change').on('change', function () { onSectionAnchorChange(section, $(this).val()); });
        $(`#ts_section_prompt_${section}`).off('input').on('input', () => onSectionPromptInput(section));
        $(`#ts_section_prompt_restore_${section}`).off('click').on('click', () => onSectionPromptRestoreClick(section));
        $(`#ts_section_content_restore_${section}`).off('click').on('click', () => onSectionContentRestoreClick(section));
        $(`#ts_force_summarize_${section}`).off('click').on('click', () => forceSummarizeSection(section, false));
        $(`#ts_section_settings_toggle_${section}`).off('click').on('click', function () {
            $(`#ts_section_settings_${section}`).slideToggle(200, 'swing');
        });
    }
}

// --- Init ---

jQuery(async function () {
    // Load default prompts from external files before anything else
    await loadDefaultPrompts();

    // Ensure settings object exists
    if (!extension_settings[SETTINGS_KEY]) {
        extension_settings[SETTINGS_KEY] = {};
    }

    async function addExtensionControls() {
        const settingsHtml = await renderExtensionTemplateAsync(extensionName, 'settings', {
            defaultSettings,
            summarySections,
            defaultSectionLabels,
            defaultSectionPrompts,
        });
        // Create our own container since we're a standalone extension
        const container = $('<div id="tech_summarize_container" class="extension_container"></div>');
        container.append(settingsHtml);
        $('#extensions_settings2').append(container);
        setupListeners();
        $('#tsExtensionPopoutButton').off('click').on('click', function (e) {
            doPopout(e);
            e.stopPropagation();
        });
    }

    await addExtensionControls();
    loadSettings();
    eventSource.on(event_types.CHAT_CHANGED, onChatChanged);
    // The injected memory is built from settings(), which is reconciled with the chat only on these
    // events. Deleting or swiping away a section's anchor message changes what the chat resolves to,
    // so re-pull (read-only) to keep the injection in sync without a chat switch.
    for (const evt of ['MESSAGE_DELETED', 'MESSAGE_SWIPED']) {
        if (event_types[evt]) eventSource.on(event_types[evt], onChatChanged);
    }
    // New messages raise the highest index the pointer can take.
    for (const evt of ['MESSAGE_SENT', 'MESSAGE_RECEIVED']) {
        if (event_types[evt]) eventSource.on(event_types[evt], refreshSectionAnchors);
    }
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'summarize',
        callback: summarizeCallback,
        namedArgumentList: [
            SlashCommandNamedArgument.fromProps({
                name: 'section',
                description: 'section to summarize: characters, body, or lore',
                typeList: [ARGUMENT_TYPE.STRING],
                defaultValue: '',
                enumList: summarySections,
            }),
            SlashCommandNamedArgument.fromProps({
                name: 'prompt',
                description: 'prompt to use for summarization',
                typeList: [ARGUMENT_TYPE.STRING],
                defaultValue: '',
            }),
            SlashCommandNamedArgument.fromProps({
                name: 'quiet',
                description: 'suppress the toast message when summarizing the chat',
                typeList: [ARGUMENT_TYPE.BOOLEAN],
                defaultValue: 'false',
                enumList: commonEnumProviders.boolean('trueFalse')(),
            }),
        ],
        unnamedArgumentList: [
            new SlashCommandArgument('text to summarize', [ARGUMENT_TYPE.STRING], false, false, ''),
        ],
        helpString: 'Summarizes the given text or the current chat. Use section= to summarize a specific section (characters, body, lore). Without section=, summarizes all sections.',
        returns: ARGUMENT_TYPE.STRING,
    }));

    const summaryMacroHandler = () => {
        const sections = settings().sections || {};
        const parts = summarySections
            .map(s => (sections[s] && sections[s].content) || '')
            .filter(Boolean);
        if (parts.length > 0) {
            return parts.join('\n\n');
        }
        // Fallback to scanning the chat
        const latestMemory = getLatestMemoryFromChat(getContext().chat);
        return [latestMemory.characters, latestMemory.body, latestMemory.lore].filter(Boolean).join('\n\n');
    };

    // Register per-section macros
    const registerSectionMacro = (sectionName) => {
        const handler = () => {
            const sections = settings().sections || {};
            return (sections[sectionName] && sections[sectionName].content) || '';
        };
        if (power_user.experimental_macro_engine) {
            macros.register(`summary_${sectionName}`, {
                category: MacroCategory.CHAT,
                description: `Returns the ${defaultSectionLabels[sectionName]} summary from the current chat.`,
                handler: () => handler(),
            });
        } else {
            MacrosParser.registerMacro(`summary_${sectionName}`,
                () => handler(),
                `Returns the ${defaultSectionLabels[sectionName]} summary from the current chat.`);
        }
    };

    for (const section of summarySections) {
        registerSectionMacro(section);
    }

    // Combined summary macro
    if (power_user.experimental_macro_engine) {
        macros.register('summary', {
            category: MacroCategory.CHAT,
            description: 'Returns the combined summary from all sections of the current chat.',
            handler: () => summaryMacroHandler(),
        });
    } else {
        MacrosParser.registerMacro('summary',
            () => summaryMacroHandler(),
            'Returns the combined summary from all sections of the current chat.');
    }
});
