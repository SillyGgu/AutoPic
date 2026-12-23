import { createAutopicId } from './id.mjs';
import { parseCharacterPromptFile, serializeCharacterPrompts } from './character-prompt-file.mjs';
import {
    STRUCTURED_BLOCKS_PROMPT, STRICT_TAG_BLOCKS_PROMPT, MANUAL_GENERATION_PROMPT,
    LEGACY_MANUAL_GENERATION_PROMPT, PREVIOUS_MANUAL_GENERATION_PROMPT, MANUAL_PLACEMENT_PROMPTS, PREVIOUS_FREE_PLACEMENT_PROMPT,
    OUTFIT_PROMPT, buildOutfitPrompt,
} from './prompt-templates.mjs';
import { composeManualPrompt, requestManualPrompt } from './manual-prompt.mjs';
import { bindManualPresetSelection, showManualGenerationOptions } from './manual-ui.mjs';
import { removeManualArtifacts, hasManualArtifacts, manualParagraphs, manualContext, parseManualPlan, insertManualIllustrations } from './manual-generation.mjs';
import { slotMarkup, slotIds, slotRecord, reserveSlot, writeSlot, addSlotPage, renderSlots, clearSlotPrompts, pruneSlots, configureSlotProtection, slotSubscription, restoreSlotMarkup, stripSlotLeftovers } from './image-slots.mjs';
import * as ST_MEDIA from '../../../constants.js';
import { gallerySources, selectedGallerySource, recoverGalleryRecords, syncGalleryMedia } from './gallery.mjs';
import { parseAutopic } from './structured-prompt.mjs';
import { imageKey, rememberImage, imageRecord, imageStyle, imageHistory, addImageHistory, resolveRecord, migrateImageRecords, pruneImageRecords, clearImageRecords } from './image-records.mjs';
import { extension_settings, getContext } from '../../../extensions.js';
import {
    generateRaw,
    saveSettingsDebounced,
    eventSource,
    event_types,
    updateMessageBlock,
    characters,
    getRequestHeaders,
    getThumbnailUrl,
} from '../../../../script.js';
import { appendMediaToMessage } from '../../../../script.js';
import { download, regexFromString, saveBase64AsFile } from '../../../utils.js';
import { isDirect, syncCharacterPositionVisibility, bindDirectSettings, refreshDirectSettings, generateDirect, readMetadataBuffer, MAX_IMAGE_BYTES, getDirectModels, createPromptDrafts, currentDirectSettings, setSectionEnabled } from './nai-direct.mjs';
import { RESOLUTION_PRESETS, resolutionPreset, metadataCharacters } from './nai-metadata-import.mjs';
import { createAppearanceImportDialog } from './appearance-image-import.mjs';
import { createStyleController, withStyle, rememberStyleImage, stylesFor } from './style-library.mjs';
import { el, renderStylePicker, createStyleGallery, dialogTitle, styleStateText } from './style-ui.mjs';
import { createFolders, createFolderPicker, emptyFolder, folderBox, forgetPictures, groupByFolder, moveToFolder } from './folders.mjs';
import { createQuickPanel } from './quick-panel.mjs';
import { watchSelects } from './select-fit.mjs';
import { activeReferences, addReferenceFile, letterboxReference, migrateReferences, referenceUrl, renderReferences } from './references.mjs';
import { CHARACTER_TAG_PROMPT, isPreviousTagPrompt, CHARACTER_TASK_TAG, createTaggerDialog, profileText } from './character-tagger.mjs';
import { user_avatar } from '../../../personas.js';
import { power_user } from '../../../power-user.js';
import { loadWorldInfo, world_info, world_names, METADATA_KEY } from '../../../world-info.js';
import { SlashCommandParser } from '../../../slash-commands/SlashCommandParser.js';
import { Popup, POPUP_RESULT, POPUP_TYPE } from '../../../popup.js';
import { ConnectionManagerRequestService } from '../../shared.js';


const extensionName = 'AutoPic';
// 하드코딩 금지 — 실제 설치된 폴더 경로를 자동 계산 (폴더명이 무엇이든 자기 폴더의 html을 읽음)
const extensionFolderPath = new URL('.', import.meta.url).pathname.replace(/\/$/, '');

const PERSONA_KEY = 'persona:';

/** 지금 대화 중인 봇에 저장한 외형. 켜져 있고 태그가 있는 것만 돌려준다. */
function getCurrentAutopicCharacterPromptsForNai() {
    return readAppearances(currentCharacter()?.avatar);
}

function currentCharacter() {
    const context = getContext();
    return characters[context.characterId ?? characters.findIndex(c => c.avatar === context.character?.avatar)];
}

function readAppearances(key) {
    try {
        const entries = key && extension_settings[extensionName]?.characterPrompts?.[key];
        if (!Array.isArray(entries)) return [];
        return entries
            .map((item, index) => ({
                name: String(item?.name ?? '').trim(),
                prompt: String(item?.prompt ?? '').trim(),
                clothing: String(item?.clothing ?? '').trim(),
                uc: String(item?.uc ?? '').trim(),
                ...(isDirect(getNaiParams()) && item?.center ? { center: { ...item.center } } : {}),
                enabled: item?.enabled !== false,
                source: 'autopic',
                slot: index + 1,
            }))
            .filter(item => item.enabled && item.prompt);
    } catch (error) {
        console.warn('[AutoPic Interceptor] Failed to collect AutoPic character prompts:', error);
        return [];
    }
}

function shouldUseAutopicNaiProxy() {
    const nai = getNaiParams();
    if (isDirect(nai)) return false;
    if (!nai?.useServerPlugin) return !!pendingNaiPayload;
    const seedValue = Number(nai?.seed);
    const seedActive = !!nai?.seedEnabled && Number.isInteger(seedValue) && seedValue >= 0;
    // ★ Vibe가 켜져 있고 base64 이미지가 하나라도 있으면 무조건 프록시 경유(서버에서 encode-vibe 수행)
    const vibeActive = !!nai?.vibeEnabled
        && Array.isArray(nai?.vibeImages)
        && nai.vibeImages.some(v => v?.base64);
    // ★ 레퍼런스가 켜져 있고 이미지가 있으면 무조건 프록시 경유
    const refActive = activeReferences(nai, LEGACY_REFERENCES).length > 0;
	return !!pendingNaiPayload
		|| Number(nai?.cfg_rescale ?? 0) > 0
		|| seedActive
		|| vibeActive
		|| refActive
		|| getCurrentAutopicCharacterPromptsForNai().length > 0;
}

// ── NAI fetch 인터셉터 ────────────────────────────────────────
// ST의 /api/novelai/generate-image 요청을 가로채서
// AutoPic 프록시(/api/plugins/autopic/generate-image)로 리다이렉트한다.
// 프록시는 cfg_rescale을 포함해 NAI API에 전달한다.
(function installNaiFetchInterceptor() {
    const _fetch = window.fetch.bind(window);
    window.fetch = async function (input, init, ...rest) {
        const url = typeof input === 'string' ? input
            : (input instanceof Request ? input.url : String(input));

        if (url.includes('/api/novelai/generate-image') && init?.body && shouldUseAutopicNaiProxy()) {
            try {
                const body = JSON.parse(init.body);
                const naiParams = getNaiParams();
                const cfg  = naiParams?.cfg_rescale ?? 0;
				let autopicCharacterPrompts;
				if (pendingNaiPayload) {
					autopicCharacterPrompts = [];
				} else {
					// ST 기본 reroll: body.input에 <autopic> 블록이 포함된 경우 직접 파싱
					const stRerollParsed = (() => {
						try {
							const mainPrompt = body.input || body.prompt || '';
							const parsed = getStructuredRequestsFromText(mainPrompt);
							if (parsed.length > 0 && parsed[0].naiPayload?.characterPrompts?.length > 0) {
								return parsed[0].naiPayload;
							}
						} catch (_) {}
						return null;
					})();

					if (stRerollParsed) {
						autopicCharacterPrompts = stRerollParsed.characterPrompts;
						console.log('[AutoPic Interceptor] ST reroll: body.prompt에서 apchar extra prompt 파싱 성공:', autopicCharacterPrompts);
						// <autopic> 블록을 body.prompt에서 제거하고 scene을 주입
						const scenePrompt = stRerollParsed.prompt || '';
						body.prompt = (body.prompt || '').replace(/<autopic\b[^>]*>[\s\S]*?<\/autopic>/gi, '').trim();
						if (scenePrompt) {
							body.prompt = body.prompt ? body.prompt + ', ' + scenePrompt : scenePrompt;
						}
						console.log('[AutoPic Interceptor] ST reroll: body.prompt에서 <autopic> 제거 및 scene 주입 완료:', scenePrompt);
					} else {
						autopicCharacterPrompts = getCurrentAutopicCharacterPromptsForNai();
					}
				}
                const existingCharacterPrompts = Array.isArray(body.characterPrompts) ? body.characterPrompts : [];
                const pendingCharacterPrompts = Array.isArray(pendingNaiPayload?.characterPrompts)
                    ? pendingNaiPayload.characterPrompts
                    : [];

                body.cfg_rescale = cfg;
                body.character_positions_ai_choice = !!naiParams?.useCharacterPositionsAiChoice;
                const seedValue = Number(naiParams?.seed);
                if (naiParams?.seedEnabled && Number.isInteger(seedValue) && seedValue >= 0) {
                    body.seed = seedValue;
                }

                // Vibe Transfer 주입
                if (naiParams?.vibeEnabled && Array.isArray(naiParams?.vibeImages) && naiParams.vibeImages.length > 0) {
                    const validVibes = naiParams.vibeImages.filter(v => v?.base64);
                    if (validVibes.length > 0) {
                        body.reference_image_multiple = validVibes.map(v => v.base64);
                        body.reference_information_extracted_multiple = validVibes.map(v => typeof v.infoExtracted === 'number' ? v.infoExtracted : 1.0);
                        body.reference_strength_multiple = validVibes.map(v => typeof v.strength === 'number' ? v.strength : 0.6);
                        console.log('[AutoPic Interceptor] Vibe Transfer 주입:', validVibes.length, '장');
                    }
                }

                // 레퍼런스 이미지 (Director Reference) 주입
                const [ref] = activeReferences(naiParams, LEGACY_REFERENCES);
                if (ref) {
                    try {
                        body.reference_image = await letterboxReference(referenceUrl(naiParams, ref));
                        body.reference_strength = Math.min(1, ref.strength ?? 1);
                        body.reference_fidelity = ref.fidelity ?? 1;
                        body.reference_mode = ref.mode;
                    } catch (error) { toastr.warning(`${error.message} 참조 없이 그립니다.`, '오토픽'); }
                }
                if (pendingNaiPayload?.negative_prompt) {
                    body.negative_prompt = [body.negative_prompt, pendingNaiPayload.negative_prompt]
                        .filter(Boolean)
                        .join(', ');
                }
                body.characterPrompts = [
                    ...existingCharacterPrompts,
                    ...pendingCharacterPrompts,
                    ...autopicCharacterPrompts,
                ];
                console.log('[AutoPic Interceptor] cfg_rescale 주입:', cfg, '→ 프록시로 리다이렉트');

                console.log('[AutoPic Interceptor] characterPrompts:', body.characterPrompts.length);

                const newInit = { ...init, body: JSON.stringify(body) };
                const proxyResponse = await _fetch('/api/plugins/autopic/generate-image', newInit, ...rest);

                const vibeWarning = proxyResponse.headers?.get?.('X-AutoPic-Vibe-Warning');
                if (vibeWarning) {
                    toastr.warning(decodeURIComponent(vibeWarning), 'AutoPic Vibe Transfer');
                }

                // 프록시 응답을 클론해서 PROHIBITED_CONTENT 여부 확인
                const cloned = proxyResponse.clone();
                try {
                    const json = await cloned.json();
                    if (json && json.statusCode === 400 && json.message && json.message.includes('PROHIBITED_CONTENT')) {
                        console.warn('[AutoPic Interceptor] PROHIBITED_CONTENT 감지 → 원본 경로로 fallback 재시도');
                        return _fetch(input, init, ...rest);
                    }
                    if (json?.code === 'AUTOPIC_VIBE_ENCODE_FAILED') {
                        toastr.error(
                            json.message || 'Vibe Transfer 이미지 인코딩에 실패했습니다. Vibe 이미지를 확인하거나 Vibe Transfer를 끄고 다시 시도해주세요.',
                            'AutoPic Vibe Transfer',
                        );
                    }
                    if (json?.code === 'AUTOPIC_NAI_CONCURRENT_LOCK' || json?.statusCode === 429 || proxyResponse.status === 429) {
                        toastr.error(json?.message || 'NovelAI가 아직 이전 이미지 생성을 처리 중입니다. 잠시 후 다시 시도해주세요.', 'AutoPic');
                    }
                } catch (_) {
                    // JSON 파싱 실패 시 그냥 원본 응답 반환
                }

                return proxyResponse;
            } catch (e) {
                console.warn('[AutoPic Interceptor] 파싱 실패, 원본 요청 통과:', e);
            }
        }

        return _fetch(input, init, ...rest);
    };
})();
// ─────────────────────────────────────────────────────────────

// ── NAI cfg_rescale 파라미터 ──────────────────────────────────
const NAI_DEFAULTS = {
    generationMode: 'legacy',
    cfg_rescale: 0.0,
    useNaiRescale: false,
    useServerPlugin: false,
    useCharacterPositionsAiChoice: true,
    seedEnabled: false,
    seed: '',
    // Vibe Transfer
    vibeEnabled: false,
    vibeImages: [],          // [{ base64: string, infoExtracted: number, strength: number, favorite: boolean }]
    // 레퍼런스 이미지 (NAI Precise / Director Reference)
    refEnabled: false,
    refImage: '',            // base64 (data URL 접두사 제거)
    refStrength: 1.0,
    refFidelity: 1.0,
    refMode: 'character&style',   // 'character&style' | 'character' | 'style'
};
// ST 이미지 생성 확장을 거칠 때는 서버 플러그인이 참조 한 장만 받는다.
const LEGACY_REFERENCES = { max: 1, strengthMax: 1, fidelity: true, outfit: false, bucket: false };
const TAGGING_DEFAULTS = { template: CHARACTER_TAG_PROMPT, profileId: '', maxTokens: 4000 };
const MANUAL_DEFAULTS = {
    enabled: true,
    profileId: '',
    maxTokens: 700,
    template: MANUAL_GENERATION_PROMPT,
};
let manualGenerationBusy = false;

function getNaiParams() {
    const s = extension_settings[extensionName];
    if (!s.naiParams) s.naiParams = { ...NAI_DEFAULTS };
    for (const [k, v] of Object.entries(NAI_DEFAULTS)) {
        if (s.naiParams[k] === undefined) s.naiParams[k] = v;
    }
    migrateReferences(s.naiParams);
    return s.naiParams;
}

function getManualParams() {
    const s = extension_settings[extensionName];
    if (!s.manualGeneration) s.manualGeneration = { ...MANUAL_DEFAULTS };
    for (const [k, v] of Object.entries(MANUAL_DEFAULTS)) {
        if (s.manualGeneration[k] === undefined) s.manualGeneration[k] = v;
    }
    if ([LEGACY_MANUAL_GENERATION_PROMPT, PREVIOUS_MANUAL_GENERATION_PROMPT].includes(s.manualGeneration.template)) {
        s.manualGeneration.template = MANUAL_GENERATION_PROMPT;
    }
    if (s.manualGeneration.placementTemplates?.free === PREVIOUS_FREE_PLACEMENT_PROMPT) {
        s.manualGeneration.placementTemplates.free = MANUAL_PLACEMENT_PROMPTS.free;
    }
    return s.manualGeneration;
}

function getTaggingParams() {
    const s = extension_settings[extensionName], saved = s.characterTagging;
    if (saved?.template && isPreviousTagPrompt(saved.template)) delete saved.template;
    return s.characterTagging = { ...TAGGING_DEFAULTS, ...saved };
}

function getOutfitPrompt() {
    return buildOutfitPrompt(extension_settings[extensionName].outfitPromptTemplate ?? OUTFIT_PROMPT);
}
// ─────────────────────────────────────────────────────────────

const INSERT_TYPE = {
    DISABLED: 'disabled',
    INLINE: 'inline',
    NEW_MESSAGE: 'new',
    REPLACE: 'replace',
};

const INSERT_LABELS = {
    [INSERT_TYPE.INLINE]: '메시지 아래에 넣기',
    [INSERT_TYPE.REPLACE]: '글 사이에 넣기',
    [INSERT_TYPE.NEW_MESSAGE]: '새 메시지로 올리기',
};
const THEMES = ['auto', 'dark', 'light', 'pink'];
const MAX_RECENT_IMAGES = 24;
const MAX_COVER_CHOICES = 12;

let pendingNaiPayload = null;
const autopicMessageObservers = new Map();

function initializeAllManualButtons() {
    const context = getContext();
    if (context && context.chat) {
        context.chat.forEach((_, index) => addManualGenerateButtonToMessage(index));
    }
}

function addManualGenerateButtonToMessage(mesId) {
    const manual = getManualParams();
    const $message = $(`.mes[mesid="${mesId}"]`);
    const message = getContext()?.chat?.[mesId];

    if (!$message.length || !message || message.is_user) return;

    if (!manual.enabled) {
        $message.find('.autopic-manual-generate-btn').remove();
        return;
    }

    if ($message.find('.autopic-manual-generate-btn').length) return;

    const $target = $message.find('.extraMesButtons').first();
    if (!$target.length) return;

    const $btn = $('<div>')
        .addClass('mes_button autopic-manual-generate-btn fa-solid fa-image interactable')
        .attr('title', 'AutoPic 수동 이미지 생성')
        .css({ opacity: '0.8', 'margin-left': '5px', color: '#4a90e2' })
        .on('click', async (e) => {
            e.preventDefault();
            e.stopPropagation();
            const currentId = $btn.closest('.mes').attr('mesid');
            await handleManualGenerate(currentId !== undefined ? currentId : mesId);
        });

    $target.append($btn);
}

/**
 * HTML 속성 값 안전 탈출
 */
function escapeHtmlAttribute(value) {
    if (typeof value !== 'string') return '';
    return value
        .replace(/&/g, '&amp;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

function decodeHtmlAttribute(value) {
    if (typeof value !== 'string') return '';

    const textarea = document.createElement('textarea');
    textarea.innerHTML = value;
    return textarea.value;
}

function normalizeRefName(value) {
    return String(value ?? '').trim().toLowerCase();
}

function getTagContents(source, tagName) {
    const regex = new RegExp(`<${tagName}\\b([^>]*)>([\\s\\S]*?)<\\/${tagName}>`, 'gi');
    return [...String(source ?? '').matchAll(regex)].map(match => ({
        attrs: match[1] || '',
        content: decodeHtmlAttribute(match[2] || '').trim(),
    }));
}

function getAttrValue(attrs, name) {
    const regex = new RegExp(`${name}\\s*=\\s*["']([^"']*)["']`, 'i');
    const match = String(attrs ?? '').match(regex);
    return match ? decodeHtmlAttribute(match[1]).trim() : '';
}

function createAutopicImageTag(src, title, idPrefix = 'tag', message, tagId = `${idPrefix}-${createAutopicId()}`) {
    if (message) {
        rememberImage(message, src, title, recentImageStyle(src));
    }
    return `<img src="${escapeHtmlAttribute(src)}" data-autopic-id="${tagId}" title="AutoPic">`;
}

function getAutopicImagePrompt(message, image) {
    if (!image) return '';
    const slot = slotRecord(message, image.getAttribute('data-autopic-slot'));
    if (slot) return slot.editText || '';
    const record = imageRecord(message, image.getAttribute('src'));
    if (record) return record.editText;
    const saved = message?.extra?.autopic_image_prompts?.[image.getAttribute('data-autopic-id')];
    if (typeof saved === 'string') return saved;
    const title = image.getAttribute('title') || image.getAttribute('alt') || '';
    return title === 'AutoPic' ? '' : title;
}

function compactAutopicImageTitles(message) {
    if (!message?.mes?.includes('data-autopic-id')) return;
    message.mes = message.mes.replace(/<img\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi, tag => {
        if (!tag.includes('data-autopic-id')) return tag;
        const template = document.createElement('template');
        template.innerHTML = tag;
        const image = template.content.querySelector('img');
        const id = image?.getAttribute('data-autopic-id');
        const title = image?.getAttribute('title');
        if (!id || !title || title === 'AutoPic') return tag;
        rememberImage(message, image.getAttribute('src'), title);
        return tag.replace(/\btitle\s*=\s*("[^"]*"|'[^']*')/i, 'title="AutoPic"');
    });
}

// Cleanup runs on explicit edits/generation saves, never on opening the editor.
function cleanMessageImageRecords(message) {
    if (!message?.extra) return;
    pruneSlots(message);
    recoverGalleryRecords(message);
    const sources = [], ids = new Set();
    const extras = [message.extra, ...(message.swipe_info || []).map(s => s?.extra).filter(Boolean)];
    for (const extra of extras) { sources.push(...gallerySources({extra})); if (extra.image) sources.push(extra.image); }
    for (const text of [message.mes, ...(message.swipes || [])]) {
        if (!String(text || '').includes('<img')) continue;
        const template = document.createElement('template'); template.innerHTML = text;
        for (const image of template.content.querySelectorAll('img')) {
            sources.push(image.getAttribute('src') || '');
            ids.add(image.getAttribute('data-autopic-id'));
        }
    }
    pruneImageRecords(message, sources, ids);
}

async function manageImageRecords(mesId, remove) {
    const context = getContext(), message = context.chat?.[mesId];
    if (!message) return;
    const originalText = message.mes;
    if (remove && !await showPopup('이 메시지의 AutoPic 생성 정보를 삭제할까요? 이미지는 유지되지만 기존 프롬프트로 리롤할 수 없게 됩니다.', POPUP_TYPE.CONFIRM)) return;
    pruneSlots(message);
    recoverGalleryRecords(message);
    migrateImageRecords(message);
    compactAutopicImageTitles(message);
    if (remove) {
        clearSlotPrompts(message);
        clearImageRecords(message);
        for (const info of message.swipe_info || []) if (info?.extra) clearImageRecords(info);
        // Remove legacy embedded sources as well so a later read cannot resurrect them.
        const strip = text => String(text || '').replace(/<img\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi, tag => tag.includes('data-autopic-id') ? tag.replace(/\btitle\s*=\s*("[^"]*"|'[^']*')/i, 'title="AutoPic"') : tag);
        message.mes = strip(message.mes);
        if (message.swipes) message.swipes = message.swipes.map(strip);
        if (message.extra) delete message.extra.title;
        for (const info of message.swipe_info || []) if (info?.extra) delete info.extra.title;
    }
    cleanMessageImageRecords(message);
        await context.saveChat();
    // Pruning unused records does not change what is displayed. Keep the live DOM.
    if (remove || message.mes !== originalText) {
        updateMessageBlock(mesId, message);
        renderMessageSlots(mesId);
    }
    toastr.success(remove ? '생성 정보를 삭제했습니다. 이미지는 유지됩니다.' : '연결이 끊긴 생성 정보를 정리했습니다. 현재 이미지와 리롤 원문은 유지됩니다.');
}

function getScrollableParents(element) {
    const parents = [];
    let current = element?.parentElement;

    while (current && current !== document.body && current !== document.documentElement) {
        const style = window.getComputedStyle(current);
        const overflowY = style.overflowY;
        const canScroll = /(auto|scroll|overlay)/.test(overflowY) && current.scrollHeight > current.clientHeight;
        if (canScroll) parents.push(current);
        current = current.parentElement;
    }

    parents.push(document.scrollingElement || document.documentElement);
    return [...new Set(parents)];
}

function captureMessageScrollState(mesId) {
    const messageElement = document.querySelector(`.mes[mesid="${mesId}"]`);
    if (!messageElement) return null;

    return {
        mesId,
        top: messageElement.getBoundingClientRect().top,
        parents: getScrollableParents(messageElement).map(element => ({ element, scrollTop: element.scrollTop })),
    };
}

function restoreMessageScrollState(state) {
    if (!state) return;

    for (const item of state.parents) {
        if (item.element) item.element.scrollTop = item.scrollTop;
    }

    const messageElement = document.querySelector(`.mes[mesid="${state.mesId}"]`);
    const scrollingElement = document.scrollingElement || document.documentElement;
    if (messageElement && scrollingElement) {
        const delta = messageElement.getBoundingClientRect().top - state.top;
        scrollingElement.scrollTop += delta;
    }
}

function scheduleMessageScrollRestore(state) {
    restoreMessageScrollState(state);
    [0, 50, 150, 350].forEach(delay => setTimeout(() => restoreMessageScrollState(state), delay));
}

function findFirstAutopicImageRange(messageText) {
    const text = String(messageText ?? '');
    const idMatch = text.match(/data-autopic-id=["'][^"']*["']/i);
    if (!idMatch) return null;

    const idIndex = idMatch.index ?? -1;
    const imageStart = idIndex >= 0 ? text.lastIndexOf('<img', idIndex) : -1;
    if (imageStart < 0) return null;

    const lowerText = text.toLowerCase();
    const rawAutopicEnd = lowerText.indexOf('</autopic>', idIndex);
    const escapedAutopicEnd = lowerText.indexOf('&lt;/autopic&gt;', idIndex);
    let imageEnd = -1;

    if (rawAutopicEnd >= 0) {
        imageEnd = rawAutopicEnd + '</autopic>'.length;
    } else if (escapedAutopicEnd >= 0) {
        imageEnd = escapedAutopicEnd + '&lt;/autopic&gt;'.length;
    } else {
        imageEnd = text.indexOf('>', idIndex);
        if (imageEnd >= 0) imageEnd += 1;
    }

    if (imageEnd < 0) return null;

    while (text.slice(imageEnd, imageEnd + 2) === '">' || text.slice(imageEnd, imageEnd + 2) === "'>") {
        imageEnd += 2;
    }
    while (text.slice(imageEnd, imageEnd + 10).toLowerCase() === '&quot;&gt;') {
        imageEnd += 10;
    }

    return { start: imageStart, end: imageEnd };
}

function replaceFirstAutopicImageOrAppend(messageText, replacement) {
    const text = String(messageText ?? '');
    const value = String(replacement ?? '');
    const range = findFirstAutopicImageRange(text);

    if (range) {
        return text.slice(0, range.start) + value + text.slice(range.end);
    }

    return value ? `${text}${text ? '<br>' : ''}${value}` : text;
}

function stripAutopicImagesForStructuredScan(messageText) {
    let text = String(messageText ?? '');
    let guard = 0;

    while (guard < 20) {
        const range = findFirstAutopicImageRange(text);
        if (!range) break;
        text = text.slice(0, range.start) + text.slice(range.end);
        guard++;
    }

    return text;
}

function getAutopicImageTagById(messageText, autopicId) {
    const id = String(autopicId ?? '');
    if (!id) return null;

    const text = String(messageText ?? '');
    const tempDiv = document.createElement('div');

    for (const match of text.matchAll(/<img\b[^>]*>/gi)) {
        tempDiv.innerHTML = match[0];
        const img = tempDiv.querySelector('img');
        if (img?.getAttribute('data-autopic-id') === id) {
            return match[0];
        }
    }

    return null;
}

function getAutopicImageTagBySrc(messageText, src) {
    const targetSrc = String(src ?? '');
    if (!targetSrc) return null;

    const text = String(messageText ?? '');
    const tempDiv = document.createElement('div');

    for (const match of text.matchAll(/<img\b[^>]*>/gi)) {
        tempDiv.innerHTML = match[0];
        const img = tempDiv.querySelector('img');
        if (img?.getAttribute('src') === targetSrc) {
            return match[0];
        }
    }

    return null;
}

function getAutopicImageRangeById(messageText, autopicId) {
    const id = String(autopicId ?? '');
    if (!id) return null;

    const text = String(messageText ?? '');
    const tempDiv = document.createElement('div');

    for (const match of text.matchAll(/<img\b[^>]*>/gi)) {
        tempDiv.innerHTML = match[0];
        const img = tempDiv.querySelector('img');
        if (img?.getAttribute('data-autopic-id') === id) {
            return { start: match.index, end: match.index + match[0].length };
        }
    }

    return null;
}

/** 태그는 &quot; 같은 기호를 풀어서 찾으므로, 풀기 전 글에서 같은 자리의 글자를 돌려준다. */
function sourceTag(text, tag) {
    if (!tag || text.includes(tag)) return tag;
    const places = [];
    let plain = '';
    for (const { 0: raw, index } of text.matchAll(/&(?:#x?[\da-f]+|[a-z][\da-z]*);?|\r\n?|[\s\S]/gi)) {
        const piece = raw[0] === '\r' ? '\n' : raw.length > 1 ? decodeHtmlAttribute(raw) : raw;
        for (let i = 0; i < piece.length; i++) places.push([index, index + raw.length]);
        plain += piece;
    }
    const at = plain.indexOf(tag);
    return at < 0 ? tag : text.slice(places[at][0], places[at + tag.length - 1][1]);
}

function replaceOrAppendAutopicTag(messageText, fullTag, replacement) {
    const text = String(messageText ?? '');
    const value = String(replacement ?? '');
    const rawTag = String(fullTag ?? '');
    const escapedTag = rawTag ? escapeHtmlAttribute(rawTag) : '';
    const idMatch = rawTag.match(/data-autopic-id=["']([^"']*)["']/i);

    if (idMatch?.[1]) {
        const range = getAutopicImageRangeById(text, idMatch[1]);
        if (range) {
            return text.slice(0, range.start) + value + text.slice(range.end);
        }

        const id = idMatch[1].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const imageByIdRegex = new RegExp(`<img\\b(?=[\\s\\S]*?data-autopic-id=["']${id}["'])[\\s\\S]*?(?:"?>|&quot;&gt;)`, 'i');
        if (imageByIdRegex.test(text)) {
            return text.replace(imageByIdRegex, () => value);
        }
    }

    if (rawTag && text.includes(rawTag)) {
        return text.replace(rawTag, () => value);
    }

    if (escapedTag && text.includes(escapedTag)) {
        return text.replace(escapedTag, () => value);
    }

    const source = sourceTag(text, rawTag);
    if (source && text.includes(source)) {
        return text.replace(source, () => value);
    }

    const rawAutopicRegex = /<autopic\b[^>]*>[\s\S]*?<\/autopic>/i;
    if (rawAutopicRegex.test(text)) {
        return text.replace(rawAutopicRegex, () => value);
    }

    const escapedAutopicRegex = /&lt;autopic\b[\s\S]*?&lt;\/autopic&gt;/i;
    if (escapedAutopicRegex.test(text)) {
        return text.replace(escapedAutopicRegex, () => value);
    }

    const rawPicRegex = /<pic[^>]*\sprompt="[^"]*"[^>]*>/i;
    if (rawPicRegex.test(text)) {
        return text.replace(rawPicRegex, () => value);
    }

    const escapedPicRegex = /&lt;pic[\s\S]*?&gt;/i;
    if (escapedPicRegex.test(text)) {
        return text.replace(escapedPicRegex, () => value);
    }

    return value ? `${text}${text ? '<br>' : ''}${value}` : text;
}

function replaceExactAutopicTargetOrAppend(messageText, fullTag, replacement) {
    const text = String(messageText ?? '');
    const value = String(replacement ?? '');
    const rawTag = String(fullTag ?? '');
    const escapedTag = rawTag ? escapeHtmlAttribute(rawTag) : '';
    const idMatch = rawTag.match(/data-autopic-id=["']([^"']*)["']/i);

    if (idMatch?.[1]) {
        const range = getAutopicImageRangeById(text, idMatch[1]);
        if (range) {
            return text.slice(0, range.start) + value + text.slice(range.end);
        }
    }

    if (rawTag && text.includes(rawTag)) {
        const start = text.indexOf(rawTag);
        const end = start + rawTag.length;
        let removeEnd = end;
        const afterRawTag = text.slice(end);
        const pairedImageMatch = afterRawTag.match(/^((?:\s|<br\s*\/?>|&nbsp;)*)<img\b[^>]*data-autopic-id=["'][^"']*["'][^>]*(?:"?>|&quot;&gt;)/i);

        if (pairedImageMatch) {
            const tempDiv = document.createElement('div');
            const imageTagMatch = pairedImageMatch[0].match(/<img\b[\s\S]*?(?:"?>|&quot;&gt;)/i);
            tempDiv.innerHTML = imageTagMatch?.[0] || '';
            const img = tempDiv.querySelector('img');
            const pairedPrompt = img ? decodeHtmlAttribute(img.getAttribute('title') || img.getAttribute('alt') || '') : '';
            if (pairedPrompt.trim() === decodeHtmlAttribute(rawTag).trim()) {
                removeEnd = end + pairedImageMatch[0].length;
            }
        }

        return text.slice(0, start) + value + text.slice(removeEnd);
    }

    if (escapedTag && text.includes(escapedTag)) {
        return text.replace(escapedTag, () => value);
    }

    return value ? `${text}${text ? '<br>' : ''}${value}` : text;
}

function getCurrentAutopicCharacterLibraryForNai() {
    const items = getCurrentAutopicCharacterPromptsForNai();
    const byName = new Map();

    for (const item of items) {
        if (item.name && !byName.has(normalizeRefName(item.name))) {
            byName.set(normalizeRefName(item.name), item);
        }
    }

    return { items, byName };
}

function parseStructuredPicBlock(fullTag, content) {
    const scene = getTagContents(content, 'scene').map(item => item.content).filter(Boolean).join(', ');
    const uc = getTagContents(content, 'uc').map(item => item.content).filter(Boolean).join(', ');
    const charBlocks = getTagContents(content, 'apchar');
    const { byName } = getCurrentAutopicCharacterLibraryForNai();
    const characterPrompts = [];

    for (const block of charBlocks) {
        const ref = getAttrValue(block.attrs, 'ref') || getAttrValue(block.attrs, 'name');
        const refKey = normalizeRefName(ref);
        const extraPrompt = block.content;

        if (refKey && byName.has(refKey)) {
            const baseCharacter = byName.get(refKey);
            characterPrompts.push({
                name: baseCharacter.name,
                prompt: [baseCharacter.prompt, extraPrompt].filter(Boolean).join(', '),
                uc: baseCharacter.uc || '',
                ...(baseCharacter.center ? { center: baseCharacter.center } : {}),
                enabled: true,
                source: 'autopic-ref',
                ref,
            });
            continue;
        }

        if (refKey) {
            console.warn(`[AutoPic] Character ref not found: "${ref}". Treating it as a normal character prompt.`);
        }

        if (extraPrompt) {
            characterPrompts.push({
                name: ref || '',
                prompt: extraPrompt,
                enabled: true,
                source: refKey ? 'unmatched-ref' : 'structured',
                ref,
            });
        }
    }

    return {
        fullTag,
        prompt: scene,
        editText: fullTag,
        naiPayload: {
            prompt: scene,
            negative_prompt: uc,
            characterPrompts,
        },
        isStructured: true,
    };
}

function getStructuredRequestsFromText(text) {
    return extractPicRequests(text, /<pic[^>]*\sprompt="([^"]*)"[^>]*?>/g)
        .filter(request => request.isStructured);
}

function extractPicRequests(messageText, fallbackRegex) {
    const text = decodeHtmlAttribute(String(messageText ?? ''));
    const requests = [];
    const structuredRegex = /<autopic\b([^>]*)>([\s\S]*?)<\/autopic>/gi;

    for (const match of text.matchAll(structuredRegex)) {
        const request = parseStructuredPicBlock(match[0], match[2] || '');
        if (request.prompt || request.naiPayload.characterPrompts.length > 0) {
            requests.push(request);
        }
    }

    if (requests.length > 0) {
        return requests;
    }

    // 기호를 먼저 풀면 태그 안의 &quot;에서 내용이 끊기므로, 원래 글에서 찾은 것을 우선한다.
    const original = [...String(messageText ?? '').matchAll(fallbackRegex)], decoded = [...text.matchAll(fallbackRegex)];
    return (decoded.length > original.length ? decoded : original).map(match => ({
        fullTag: match[0],
        prompt: decodeHtmlAttribute(match[1] || '').trim(),
        editText: decodeHtmlAttribute(match[1] || '').trim(),
        naiPayload: null,
        isStructured: false,
    }));
}

const defaultAutoPicSettings = {
    translationCompatibility: 'off',
    insertType: INSERT_TYPE.DISABLED,
    lastNonDisabledType: INSERT_TYPE.INLINE, 
    theme: 'auto',
    quickButton: true,
    showRecent: true,
    showQuickProfile: false,
    wandHidden: [],
    recentImages: [],
    promptInjection: {
        enabled: true,
        prompt: `<image_generation>\nWhen an image should be generated, insert exactly one structured image block at the end of the reply.\nUse this format:\n<autopic>\n<scene>background, location, mood, composition, camera distance, lighting, non-character situation tags</scene>\n<apchar ref="registered character name">temporary expression, pose, action, contextually adapted outfit, interaction tags only</apchar>\n<apchar>full visual tags for an unregistered character</apchar>\n<uc>optional negative prompt tags only when needed</uc>\n</autopic>\nRules:\n- Write image tags in English.\n- Do not write final NovelAI character prompts yourself; AutoPic will assemble them.\n- If a character is registered in AutoPic, use <apchar ref="name"> and do not repeat their base appearance tags.\n- If a character is not registered in AutoPic, use <apchar> with their full appearance tags.\n- Put background, place, mood, composition, count tags, and shared actions in <scene>.\n- Put character-specific pose, expression, action, and contextually adapted clothing in the matching <apchar> block.\n- If a registered character has an <apchar_outfit> field, treat it as their default clothing reference. Adapt it freely to the scene; do not copy it verbatim.\n- Do not use Character 1: labels inside <scene>.\n</image_generation>`,
        regex: '/<pic[^>]*\\sprompt="([^"]*)"[^>]*?>/g',
        position: 'deep_system',
        depth: 0, 
    },
    promptPresets: {
        "Default": `<image_generation>\nWhen an image should be generated, insert exactly one structured image block at the end of the reply.\nUse this format:\n<autopic>\n<scene>background, location, mood, composition, camera distance, lighting, non-character situation tags</scene>\n<apchar ref="registered character name">temporary expression, pose, action, contextually adapted outfit, interaction tags only</apchar>\n<apchar>full visual tags for an unregistered character</apchar>\n<uc>optional negative prompt tags only when needed</uc>\n</autopic>\nRules:\n- Write image tags in English.\n- Do not write final NovelAI character prompts yourself; AutoPic will assemble them.\n- If a character is registered in AutoPic, use <apchar ref="name"> and do not repeat their base appearance tags.\n- If a character is not registered in AutoPic, use <apchar> with their full appearance tags.\n- Put background, place, mood, composition, count tags, and shared actions in <scene>.\n- Put character-specific pose, expression, action, and contextually adapted clothing in the matching <apchar> block.\n- If a registered character has an <apchar_outfit> field, treat it as their default clothing reference. Adapt it freely to the scene; do not copy it verbatim.\n- Do not use Character 1: labels inside <scene>.\n</image_generation>`
    },
    linkedPresets: {},
    characterPrompts: {},
    naiParams: { ...NAI_DEFAULTS },
    manualGeneration: { ...MANUAL_DEFAULTS },
    outfitPromptTemplate: OUTFIT_PROMPT,
};

const STRUCTURED_BLOCKS_PROMPT_VERSION = 7;
const STRICT_TAG_BLOCKS_PROMPT_VERSION = 4;
const BUILT_IN_PROMPT_UPDATE_OFFER_VERSION = `${STRUCTURED_BLOCKS_PROMPT_VERSION}:${STRICT_TAG_BLOCKS_PROMPT_VERSION}`;



defaultAutoPicSettings.promptInjection.prompt = STRUCTURED_BLOCKS_PROMPT;
defaultAutoPicSettings.promptPresets.Default = STRUCTURED_BLOCKS_PROMPT;
defaultAutoPicSettings.promptPresets["Structured Blocks"] = STRUCTURED_BLOCKS_PROMPT;
defaultAutoPicSettings.promptPresets["Strict Tag Blocks"] = STRICT_TAG_BLOCKS_PROMPT;
function refreshNaiUI(options) {
        // NAI cfg_rescale UI 업데이트
        const nai = getNaiParams();
		$('#nai_use_server_plugin').prop('checked', !!nai.useServerPlugin);
		setSectionEnabled('#nai_plugin_options', !!nai.useServerPlugin || isDirect(nai));
        $('#nai_character_positions_ai_choice').prop('checked', !!nai.useCharacterPositionsAiChoice);
		$('#nai_cfg_rescale').val(nai.cfg_rescale);
		$('#nai_cfg_rescale_display').text(Number(nai.cfg_rescale).toFixed(2));
        $('#nai_seed_enabled').prop('checked', !!nai.seedEnabled);
        $('#nai_seed_value').val(nai.seed ?? '');
        // Vibe Transfer UI 동기화
        $('#nai_vibe_enabled').prop('checked', !!nai.vibeEnabled);
        setSectionEnabled('#nai_vibe_options', !!nai.vibeEnabled);
        renderVibeImageList();
        // 레퍼런스 이미지 (Director Reference) UI 동기화
        $('#nai_ref_enabled').prop('checked', !!nai.refEnabled);
        setSectionEnabled('#nai_ref_options', !!nai.refEnabled);
        if (!isDirect(nai)) {
            $('#nai_ref_help').text('참조할 그림의 캐릭터나 그림체를 따라 그립니다. 첫 번째 그림 한 장만 쓰며, 그림당 5 Anlas가 더 듭니다. Vibe와 함께 쓸 수 없습니다.');
            renderReferences(document.getElementById('nai_ref_list'), nai, LEGACY_REFERENCES, persist);
        }
    void refreshDirectSettings(getNaiParams, persist, options).then(scheduleUiSync);
}

/** 지시문 칸을 저장된 값으로 채운다. 고쳐 쓰고 아직 저장하지 않은 글은 덮어쓰지 않는다. */
function loadEditor(selector, value, force = false) {
    const editor = $(selector), loaded = editor.data('loaded');
    if (!force && (editor.is(':focus') || (loaded !== undefined && editor.val() !== loaded))) return;
    editor.val(value).data('loaded', editor.val());
}

function updateUI() {
    applyTheme(currentTheme());

    if ($('#autopic_settings_container').length) {
        // 설정 창을 누를 때마다 불린다. 고르는 중이거나 골라 둔 템플릿을 되돌리지 않는다.
        if (!commonBeforePick && !$('#prompt_injection_text, #prompt_preset_select').is(':focus')) {
            renderCharacterLinkUI();
        }

        $('#prompt_injection_enabled').prop('checked', extension_settings[extensionName].promptInjection.enabled);
        $('#prompt_injection_regex').val(extension_settings[extensionName].promptInjection.regex);
        $('#prompt_injection_position').val(extension_settings[extensionName].promptInjection.position);
        $('#prompt_injection_depth').val(extension_settings[extensionName].promptInjection.depth);
        
        refreshNaiUI();
        const manual = getManualParams(), tagging = getTaggingParams();
        renderProfileSelect('#autopic_manual_profile', manual.profileId);
        loadEditor('#autopic_tagging_template', tagging.template);
        $('#autopic_manual_enabled').prop('checked', !!manual.enabled);
        $('#autopic_manual_max_tokens').val(manual.maxTokens);
        loadEditor('#autopic_manual_template', manual.template);
        for (const [placement, defaultPrompt] of Object.entries(MANUAL_PLACEMENT_PROMPTS)) {
            loadEditor(`#autopic_manual_placement_${placement}`, manual.placementTemplates?.[placement] ?? defaultPrompt);
        }
        loadEditor('#autopic_outfit_template', extension_settings[extensionName].outfitPromptTemplate ?? OUTFIT_PROMPT);
    }
    scheduleUiSync();
}

/** ST의 팝업은 문자열을 HTML로 읽는다. 이름이 들어가는 안내는 항상 텍스트로 넣는다. */
function popupText(text) {
    return el('div', '', text);
}

/** ST 팝업을 그대로 쓰되 바탕과 버튼까지 오토픽 디자인으로 그린다. */
function createPopup(content, type, inputValue = '', options = {}) {
    const popup = new Popup(content, type, inputValue, options);
    popup.dlg.classList.add('ap-root', 'ap-popup', `theme-${currentTheme()}`);
    popup.mainInput.classList.add('ap-input');
    return popup;
}
function showPopup(...args) {
    return createPopup(...args).show();
}

function currentTheme() {
    const theme = extension_settings[extensionName]?.theme;
    return THEMES.includes(theme) ? theme : 'dark';
}

// ── 화면 동기화 ──────────────────────────────────────────────
// 설정은 여러 곳(설정 탭, 빠른 패널, 마술봉 메뉴)에서 바뀐다. 저장할 때마다 한 번에 맞춘다.
let uiSyncTimer = 0;
function scheduleUiSync() {
    if (uiSyncTimer) return;
    uiSyncTimer = setTimeout(() => { uiSyncTimer = 0; syncAutopicUi(); }, 0);
}
function persist() {
    saveSettingsDebounced();
    scheduleUiSync();
}

const styles = createStyleController({
    getNai: getNaiParams, isDirect,
    getSettings: () => currentDirectSettings(getNaiParams),
    getSd: () => extension_settings.sd,
    getFolders: () => styleFolders(),
    selectSdStyle(name) {
        const select = $('#sd_style');
        if (!select.find('option').filter((_, option) => option.value === name).length) {
            toastr.warning('ST 이미지 생성 확장을 켠 뒤 다시 선택해 주세요.', '오토픽');
            return;
        }
        select.val(name).trigger('change');
        scheduleUiSync();
    },
    drafts: createPromptDrafts(getNaiParams),
    save: persist,
    refresh: refreshNaiUI,
    askConfirm: name => showPopup(popupText(`그림체 ‘${name}’을(를) 삭제할까요? 지금 설정값은 그대로 남습니다.`), POPUP_TYPE.CONFIRM, '', { okButton: '삭제', cancelButton: '취소' }),
    askName: name => showPopup(popupText('그림체의 새 이름'), POPUP_TYPE.INPUT, name, { okButton: '변경', cancelButton: '취소' }),
});

// 한 번에 한 장씩 만든다. NovelAI는 동시 요청을 거절하고, 기존 /sd 경로는 전역 값을 함께 쓴다.
const generation = { queue: Promise.resolve(), active: false, waiting: 0, startedAt: 0 };

function getUiState() {
    const settings = extension_settings[extensionName];
    const nai = getNaiParams();
    const live = nai.directSettings?.[nai.generationMode] || {};
    const enabled = settings.insertType !== INSERT_TYPE.DISABLED;
    return {
        theme: currentTheme(),
        showButton: settings.quickButton !== false,
        showRecent: settings.showRecent !== false,
        showProfile: settings.showQuickProfile === true,
        profiles: connectionProfiles(),
        manualProfile: liveProfileId(getManualParams().profileId),
        enabled,
        insertType: enabled ? settings.insertType : settings.lastNonDisabledType || INSERT_TYPE.INLINE,
        modeText: INSERT_LABELS[enabled ? settings.insertType : settings.lastNonDisabledType] || INSERT_LABELS.inline,
        style: styles.view(),
        activity: generation.active ? { startedAt: generation.startedAt, waiting: generation.waiting } : null,
        size: resolutionPreset(live.width ?? RESOLUTION_PRESETS.portrait.width, live.height ?? RESOLUTION_PRESETS.portrait.height),
        seed: String(nai.seed ?? ''),
        seedLocked: !!nai.seedEnabled,
        recent: Array.isArray(settings.recentImages) ? settings.recentImages : [],
    };
}

function syncAutopicUi() {
    if (!extension_settings[extensionName]) return;
    const state = getUiState(), { style } = state;
    quickPanel.render();
    updateToggleButtonStyle();
    const root = document.getElementById('autopic_settings_container');
    if (!root?.childElementCount) return;
    $('#ap_header_status').text(`${state.enabled ? '켜짐' : '꺼짐'} · ${styleStateText(style)}`);
    $('#autopic_enabled').prop('checked', state.enabled);
    $('#autopic_insert_type [data-insert]').each(function () { this.setAttribute('aria-pressed', String(this.dataset.insert === state.insertType)); });
    $('#autopic_quick_enabled').prop('checked', state.showButton);
    $('#autopic_recent_enabled').prop('checked', state.showRecent);
    $('#autopic_quick_profile_enabled').prop('checked', state.showProfile);
    $('#autopic_settings_container [data-wand]').each(function () { this.checked = !wandHidden().includes(this.dataset.wand); });
    $('.ap-theme').each(function () { this.setAttribute('aria-pressed', String(this.dataset.theme === state.theme)); });
    renderStylePicker(document.getElementById('autopic_style_picker'), style, { onPick: pickStyle, onClear: styles.clear, onGallery: openStyleGallery });
    $('#autopic_style_undo').prop('hidden', !style.canUndo).find('span').text(style.canUndo ? `이전: ${style.canUndo}` : '');
    $('#autopic_style_modified').prop('hidden', !(style.direct && style.modified));
    $('#autopic_style_tools button').prop('disabled', !style.active);
    void renderReadiness();
}

let readinessRun = 0;
async function renderReadiness() {
    const run = ++readinessRun;
    const settings = extension_settings[extensionName], nai = getNaiParams();
    const items = [];
    if (isDirect(nai)) {
        try { await getDirectModels(); items.push([true, 'AutoPic 서버 플러그인에 연결됨']); }
        catch (error) { items.push([false, 'AutoPic 서버 플러그인에 연결할 수 없음', error.message]); }
        if (run !== readinessRun) return;
    } else if (SlashCommandParser.commands['sd']) items.push([true, 'ST 이미지 생성 확장으로 그립니다']);
    else items.push([false, 'ST 이미지 생성 확장이 꺼져 있음', '확장을 켜거나 그림체 탭에서 NovelAI 직접 생성을 선택하세요.']);

    const mainApi = getContext().mainApi;
    if (!settings.promptInjection.enabled) items.push([false, 'AI에게 지시문을 보내지 않음', '지시문 탭에서 켜야 AI가 그림 태그를 만듭니다.']);
    else if (!String(settings.promptInjection.prompt || '').trim()) items.push([false, '지시문이 비어 있음', '지시문 탭에서 템플릿을 고르세요.']);
    else if (mainApi && mainApi !== 'openai') items.push([false, '현재 API에는 지시문이 전달되지 않음', '자동 생성 지시문은 Chat Completion 연결에서만 전달됩니다.']);
    else items.push([true, settings.insertType === INSERT_TYPE.DISABLED ? '지시문 준비됨 (자동 생성을 켜면 보냅니다)' : 'AI에게 그림 지시문을 보내는 중']);

    if (getContext().powerUserSettings?.trim_sentences) items.push([false, 'ST의 ‘불완전한 문장 자르기’가 켜져 있음', '그림 태그까지 잘라 그림이 안 나올 수 있습니다. ST 설정에서 꺼 주세요.']);

    const problems = items.filter(([ok]) => !ok);
    if (!problems.length) items.splice(0, items.length, [true, '그릴 준비가 됐습니다']);
    else items.splice(0, items.length, ...problems);
    const list = document.getElementById('autopic_readiness');
    const signature = JSON.stringify(items);
    if (!list || list.dataset.signature === signature) return;
    list.dataset.signature = signature;
    list.replaceChildren(...items.map(([ok, title, help]) => {
        const row = el('li', ok ? '' : 'is-warn'), copy = el('span', '', title);
        const mark = el('i', `fa-solid ${ok ? 'fa-circle-check' : 'fa-triangle-exclamation'}`);
        mark.setAttribute('aria-hidden', 'true');
        if (help) copy.append(el('small', '', help));
        row.append(mark, copy);
        return row;
    }));
}

function pickStyle(id) {
    styles.pick(id);
}

function rememberRecentImage(src, style) {
    if (typeof src !== 'string' || src.startsWith('data:') || src.length > 600) return;
    const settings = extension_settings[extensionName];
    const previous = Array.isArray(settings.recentImages) ? settings.recentImages : [];
    settings.recentImages = [{ src, style: style || '', at: Date.now() }, ...previous.filter(item => item.src !== src)].slice(0, MAX_RECENT_IMAGES);
    persist();
}

function saveStyleCover(src, id) {
    if (!isDirect(getNaiParams())) { toastr.warning('표지는 NovelAI 직접 생성의 그림체에만 쓸 수 있습니다.', '오토픽'); return; }
    try {
        const name = styles.setCover(src, id);
        toastr.success(src ? `‘${name}’의 표지를 바꿨습니다.` : `‘${name}’의 표지를 없앴습니다.`, '오토픽');
    } catch (error) { toastr.warning(error.message, '오토픽'); }
}

/** 최근에 만든 그림의 그림체 이름. 메시지에 이름이 저장되지 않은 예전 그림에 쓴다. */
function recentImageStyle(src) {
    const key = imageKey(src);
    return getUiState().recent.find(item => imageKey(item.src) === key)?.style || '';
}

/** 그림 크게 보기. 처음에는 화면에 맞추고, 그림을 누르면 원본 크기로 바꾼다. */
async function openImageView(src, styleName) {
    const root = el('div', 'ap-dialog'), frame = el('div', 'ap-image-frame'), image = el('img', 'ap-image-view'), info = el('p', 'ap-help ap-image-info');
    const describe = () => {
        const { naturalWidth: width, naturalHeight: height } = image;
        const scaled = width > image.clientWidth + 1 || frame.classList.contains('is-original');
        frame.classList.toggle('can-zoom', scaled);
        info.textContent = [styleName && `그림체: ${styleName}`, width && `${width} × ${height}`, scaled && (frame.classList.contains('is-original') ? '누르면 화면에 맞추기' : '누르면 원본 크기')].filter(Boolean).join(' · ');
    };
    image.alt = '크게 보는 그림';
    image.addEventListener('load', describe);
    image.addEventListener('error', () => { info.textContent = '그림 파일을 찾지 못했습니다.'; });
    image.addEventListener('click', () => {
        if (!frame.classList.contains('can-zoom')) return;
        frame.classList.toggle('is-original');
        describe();
    });
    image.src = src;
    frame.append(image);
    root.append(frame, info);
    const style = styles.view();
    const popup = createPopup(root, POPUP_TYPE.TEXT, '', {
        okButton: '닫기', allowVerticalScrolling: true, onOpen: describe,
        customButtons: [
            { text: 'Seed 고정', result: POPUP_RESULT.CUSTOM1 },
            ...(style.direct && style.active ? [{ text: `‘${style.active.name}’ 표지로`, result: POPUP_RESULT.CUSTOM2 }] : []),
        ],
    });
    popup.dlg.classList.add('ap-viewer');
    popup.dlg.addEventListener('click', event => { if (event.target === popup.dlg) popup.complete(POPUP_RESULT.CANCELLED); });
    const result = await popup.show();
    if (result === POPUP_RESULT.CUSTOM1) await saveSeedFromImageSrc(src);
    if (result === POPUP_RESULT.CUSTOM2) saveStyleCover(src);
}

function openChatImage(image) {
    const message = getContext().chat?.[Number(image.closest('.mes')?.getAttribute('mesid'))], src = image.getAttribute('src');
    if (!message || !src) return;
    const slot = slotRecord(message, image.getAttribute('data-autopic-slot'));
    void openImageView(src, slot?.style || imageStyle(message, src) || recentImageStyle(src));
}

/** 완성됐지만 넣을 자리가 없어진 그림은 알림을 눌러 볼 수 있게 한다. */
function offerLostImage(src) {
    toastr.warning('그림은 완성됐지만 답변이나 채팅이 바뀌어 넣지 않았습니다. 여기를 누르면 그림을 볼 수 있습니다.', '오토픽', { timeOut: 20000, extendedTimeOut: 10000, onclick: () => void openImageView(src, recentImageStyle(src)) });
}

/** 표지 후보: 최근에 만든 그림과 지금 채팅에 들어 있는 삽화. */
function coverCandidates() {
    const chat = [];
    for (const message of getContext().chat || []) {
        if (message.is_user) continue;
        chat.push(...gallerySources(message), ...slotIds(message.mes).map(id => slotRecord(message, id)?.src));
        for (const [tag] of String(message.mes || '').matchAll(/<img\b[^>]*data-autopic-id[^>]*>/gi)) chat.push(/\bsrc="([^"]+)"/i.exec(tag)?.[1]);
    }
    const sources = [...getUiState().recent.map(item => item.src), ...chat.reverse()];
    return [...new Set(sources.filter(src => typeof src === 'string' && src && !src.startsWith('data:')))].slice(0, 60);
}

/** 파일이 남아 있는 후보만 최근 것부터 고른다. */
async function existingCovers() {
    const sources = coverCandidates(), found = [];
    while (sources.length && found.length < MAX_COVER_CHOICES) {
        const group = sources.splice(0, MAX_COVER_CHOICES), missing = await Promise.all(group.map(isMissingFile));
        found.push(...group.filter((_, index) => !missing[index]));
    }
    return found.slice(0, MAX_COVER_CHOICES);
}

/** 고른 파일은 표지 크기로 줄여 ST의 그림 폴더에 저장한다. 원본 파일은 건드리지 않는다. */
async function uploadStyleCover(file) {
    if (!file.type.startsWith('image/')) throw new Error('그림 파일만 고를 수 있습니다.');
    let bitmap;
    try { bitmap = await createImageBitmap(file); }
    catch { throw new Error('이 그림 파일은 열 수 없습니다. PNG, JPG, WebP로 다시 시도해 주세요.'); }
    const scale = Math.min(1, 640 / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();
    return saveBase64AsFile(canvas.toDataURL('image/png').split(',')[1], 'AutoPic', `cover_${createAutopicId()}`, 'png');
}

async function chooseStyleCover(id) {
    const view = styles.view();
    const target = id ? view.styles.find(style => style.id === id) : view.active;
    if (!target) return;
    const root = el('div', `ap-root ap-dialog theme-${currentTheme()}`);
    const file = el('input'), upload = el('button', 'ap-button ap-primary', '내 파일에서 고르기'), tools = el('div', 'ap-button-row');
    file.type = 'file';
    file.accept = 'image/*';
    file.hidden = true;
    upload.type = 'button';
    tools.append(upload, file);
    root.append(dialogTitle(`‘${target.name}’ 표지`), tools);
    const popup = createPopup(root, POPUP_TYPE.TEXT, '', { okButton: '닫기', allowVerticalScrolling: true });
    const choose = src => { saveStyleCover(src, target.id); void popup.complete(POPUP_RESULT.AFFIRMATIVE); };
    upload.addEventListener('click', () => file.click());
    file.addEventListener('change', async () => {
        if (!file.files[0]) return;
        upload.disabled = true;
        try { choose(await uploadStyleCover(file.files[0])); }
        catch (error) { toastr.error(error.message, '오토픽'); }
        finally { upload.disabled = false; file.value = ''; }
    });
    if (target.cover) {
        const clear = el('button', 'ap-button ap-danger', '표지 없애기');
        clear.type = 'button';
        clear.addEventListener('click', () => choose(''));
        tools.append(clear);
    }
    const sources = await existingCovers();
    root.append(el('p', 'ap-help', sources.length ? '또는 최근 삽화에서 고르세요.' : '고를 수 있는 삽화가 없습니다. 내 파일에서 골라 주세요.'));
    const grid = el('div', 'ap-cover-grid');
    for (const src of sources) {
        const node = el('button', 'ap-cover-item'), image = el('img');
        node.type = 'button';
        node.setAttribute('aria-label', '이 삽화를 표지로');
        image.loading = 'lazy';
        image.alt = '';
        image.addEventListener('error', () => node.remove(), { once: true });
        image.src = src;
        node.append(image);
        node.addEventListener('click', () => choose(src));
        grid.append(node);
    }
    root.append(grid);
    await popup.show();
}

const askText = (title, value = '') => showPopup(popupText(title), POPUP_TYPE.INPUT, value, { okButton: '확인', cancelButton: '취소' });
const askYes = text => showPopup(popupText(text), POPUP_TYPE.CONFIRM, '', { okButton: '확인', cancelButton: '취소' });
const folderDialogs = { askName: askText, askConfirm: askYes, warn: text => toastr.warning(text, '오토픽') };

async function pickFolderItems({ folder, rows, what, fallbackIcon }) {
    const root = el('div', `ap-root ap-dialog theme-${currentTheme()}`);
    const picker = createFolderPicker({ rows, fallbackIcon, placeholder: `${what} 이름 찾기` });
    root.append(dialogTitle(`‘${folder.name}’에 넣을 ${what}`), picker.root);
    return await showPopup(root, POPUP_TYPE.CONFIRM, '', { okButton: '저장', cancelButton: '취소', wide: true }) ? picker.picked : null;
}

/** 외형을 뽑을 페르소나를 프로필 사진과 이름으로 고른다. */
async function pickPersonas(rows) {
    const root = el('div', `ap-root ap-dialog theme-${currentTheme()}`);
    // 이미 고른 사람을 맨 위에 둔다.
    const settings = extension_settings[extensionName];
    const picker = createFolderPicker({
        rows: [...rows].sort((a, b) => b.inside - a.inside), fallbackIcon: 'fa-user', placeholder: '페르소나 이름 찾기', list: true,
        flat: settings.personaList === true, onFlat: on => { settings.personaList = on; persist(); },
    });
    root.append(dialogTitle('외형을 뽑을 페르소나'), picker.root);
    const popup = createPopup(root, POPUP_TYPE.CONFIRM, '', { okButton: '고르기', cancelButton: '취소' });
    popup.dlg.classList.add('ap-popup-narrow');
    return await popup.show() ? picker.picked : null;
}

const styleFolders = () => getNaiParams().styleFolders?.[getNaiParams().generationMode] ?? [];

async function openStyleGallery() {
    const settings = extension_settings[extensionName];
    const root = el('div', `ap-root ap-dialog theme-${currentTheme()}`);
    // 3.2.0 전에 그린 그림은 최근 그림에 남은 그림체 이름으로 찾아 준다.
    const getView = () => {
        const view = styles.view(), recent = getUiState().recent;
        for (const style of view.styles) style.lastImage ||= recent.find(item => item.style === style.name)?.src;
        return view;
    };
    const gallery = createStyleGallery({
        getView, sort: settings.styleSort,
        onSort: value => { settings.styleSort = value; persist(); },
        onPick: id => { pickStyle(id); gallery.render(); },
        onClear: () => { styles.clear(); gallery.render(); },
        onCover: async id => { await chooseStyleCover(id); gallery.render(); },
        // 지운 그림이 표지였다면 잊고, 다음에 그린 그림을 표지로 삼는다.
        onBroken: src => void isMissingFile(src),
        folders: createFolders({
            ...folderDialogs, getFolders: styleFolders, getItems: () => stylesFor(getNaiParams()),
            describe: items => {
                const images = new Map(getView().styles.map(style => [style.id, style.cover || style.lastImage]));
                return items.map(({ id, name }) => ({ name, image: images.get(id) }));
            },
            pickItems: options => pickFolderItems({ ...options, what: '그림체', fallbackIcon: 'fa-palette' }),
            setFolders: list => { const nai = getNaiParams(); nai.styleFolders = { ...nai.styleFolders, [nai.generationMode]: list }; },
            changed: () => { persist(); gallery.render(); },
        }),
    });
    root.append(dialogTitle('그림체 목록'), gallery.root);
    await showPopup(root, POPUP_TYPE.TEXT, '', { okButton: '닫기', wide: true, allowVerticalScrolling: true });
}

/** 카드·추가·이 채팅의 월드인포. */
function linkedWorldInfo({ avatar, card }) {
    const file = avatar.replace(/\.[^/.]+$/, '');
    const extra = world_info?.charLore?.find(item => item.name === file)?.extraBooks || [];
    return [...new Set([card.data?.extensions?.world, ...extra, getContext().chatMetadata?.[METADATA_KEY]])].filter(name => name && world_names?.includes(name));
}

/** 외형을 뽑을 수 있는 내 페르소나. 지금 쓰는 것이 맨 앞에 온다. */
function taggerPersonas() {
    forgetPictures();
    return Object.entries(power_user.personas || {}).map(([avatar, name]) => {
        const saved = power_user.persona_descriptions?.[avatar] || {}, current = avatar === user_avatar;
        const book = current ? power_user.persona_description_lorebook : saved.lorebook;
        return {
            id: avatar, name, current, title: saved.title || '', image: getThumbnailUrl('persona', avatar),
            text: String((current ? power_user.persona_description : saved.description) || '').replace(/\{\{user\}\}/gi, () => name),
            book: world_names?.includes(book) ? book : '',
        };
    }).sort((a, b) => b.current - a.current || a.name.localeCompare(b.name));
}

/** 같은 이름은 바꾸고 새 이름은 뒤에 넣는다. folder는 { id } 또는 새로 만들 { name }이고, 없으면 원래 자리에 둔다. */
function saveAppearances(avatar, people, folder = {}) {
    const same = item => item.name.toLocaleLowerCase() === folder.name?.toLocaleLowerCase();
    const folderId = folder.name ? characterFolders.list().find(same)?.id ?? characterFolders.create(folder.name) : folder.id;
    const target = folderId && characterFolders.list().find(item => item.id === folderId);
    if (target) target.closed = false;
    const table = extension_settings[extensionName].characterPrompts ??= {}, next = [...table[avatar] ?? []];
    for (const entry of people) {
        const person = target ? { ...entry, folder: folderId } : entry;
        const index = next.findIndex(item => item.name?.trim().toLocaleLowerCase() === person.name.toLocaleLowerCase());
        if (index >= 0) next[index] = { ...next[index], ...person };
        else next.push({ uc: '', ...person, enabled: true });
    }
    table[avatar] = next;
    persist();
    renderCharacterPrompts({ force: true });
    toastr.success(target ? `${people.length}명의 외형을 ‘${target.name}’ 폴더에 넣었습니다.` : `${people.length}명의 외형을 넣었습니다.`, '오토픽');
}

async function openAppearanceImport(file) {
    const character = getCharacterPromptOwner();
    if (!file || !character) return;
    const { avatar, name } = character, $button = $('#autopic_appearance_image').prop('disabled', true);
    try {
        if (file.size > MAX_IMAGE_BYTES) throw new Error('40MB 이하의 이미지를 선택해 주세요.');
        const { data } = await readMetadataBuffer(await file.arrayBuffer());
        const people = metadataCharacters(data), base = data.v4_prompt?.caption?.base_caption ?? data.prompt ?? data.input;
        const whole = !people.length;
        if (whole && !(typeof base === 'string' && base.trim())) throw new Error('이 그림에서 프롬프트를 찾지 못했습니다.');
        const popup = {};
        const root = createAppearanceImportDialog({
            owner: name, fileName: file.name, whole, people: whole ? [{ prompt: base, uc: '' }] : people,
            existing: extension_settings[extensionName].characterPrompts?.[avatar] ?? [],
            onSave: chosen => { saveAppearances(avatar, chosen); void popup.current.complete(POPUP_RESULT.AFFIRMATIVE); },
        });
        root.classList.add(`theme-${currentTheme()}`);
        popup.current = createPopup(root, POPUP_TYPE.TEXT, '', { okButton: '닫기', wide: true, allowVerticalScrolling: true });
        await popup.current.show();
    } catch (error) {
        toastr.error(error.message, '오토픽');
    } finally {
        $button.prop('disabled', !getCharacterPromptOwner());
    }
}

async function openCharacterTagger() {
    const character = getCharacterPromptOwner();
    if (!character) return;
    const { avatar, card } = character, { substituteParams } = getContext();
    const embedded = card.data?.character_book?.entries, linked = linkedWorldInfo(character);
    const EMBEDDED = '카드에 들어 있는 월드인포';
    const toEntries = entries => Object.values(entries || {})
        .map((entry, index) => ({
            id: entry.uid ?? entry.id ?? index, content: String(entry.content || ''), order: entry.displayIndex ?? index,
            title: entry.comment || entry.name || [entry.key ?? entry.keys ?? []].flat().join(', ') || '이름 없는 항목',
            disabled: entry.disable === true || entry.enabled === false,
        }))
        .filter(entry => entry.content.trim()).sort((a, b) => a.order - b.order);
    const current = () => extension_settings[extensionName].characterPrompts?.[avatar] ?? [];
    const popup = {};
    const dialog = createTaggerDialog({
        name: character.name, profile: profileText(card), personas: taggerPersonas(), pickPersonas,
        messages: (getContext().chat || []).map((message, id) => ({ id, name: message.name || '', text: message.mes, hidden: message.is_system })).filter(message => !message.hidden),
        cleanMessage: text => stripAutopicRuntimeMarkup(removeManualArtifacts(text)),
        existing: current, folders: characterFolders.list, books: linked.length || !embedded?.length ? linked : [EMBEDDED], allBooks: [...(world_names || [])],
        loadBook: async name => toEntries(name === EMBEDDED ? embedded : (await loadWorldInfo(name))?.entries),
        substitute: text => substituteParams(String(text || '')),
        getTemplate: () => getTaggingParams().template,
        connection: {
            fill: select => renderProfileSelect(select, getTaggingParams().profileId),
            setProfile: id => { getTaggingParams().profileId = id; persist(); },
            tokens: () => getTaggingParams().maxTokens,
            setTokens: value => { getTaggingParams().maxTokens = value >= 256 ? value : TAGGING_DEFAULTS.maxTokens; persist(); },
        },
        request: prompt => {
            const { profileId, maxTokens } = getTaggingParams();
            return requestManualPrompt({ profileId: liveProfileId(profileId), prompt, maxTokens, generateRaw, profileService: ConnectionManagerRequestService });
        },
        onSave: (people, folder) => {
            saveAppearances(avatar, people, folder);
            void popup.current.complete(POPUP_RESULT.AFFIRMATIVE);
        },
    });
    dialog.root.classList.add(`theme-${currentTheme()}`);
    popup.current = createPopup(dialog.root, POPUP_TYPE.TEXT, '', { okButton: '닫기', wide: true, allowVerticalScrolling: true });
    popup.current.buttonControls.prepend(dialog.summary);
    popup.current.buttonControls.append(dialog.run);
    await popup.current.show();
    dialog.cancel();
}

function setGenerationEnabled(enabled) {
    const settings = extension_settings[extensionName];
    if (enabled === (settings.insertType !== INSERT_TYPE.DISABLED)) return;
    if (enabled) settings.insertType = settings.lastNonDisabledType || INSERT_TYPE.INLINE;
    else { settings.lastNonDisabledType = settings.insertType; settings.insertType = INSERT_TYPE.DISABLED; }
    persist();
}

/** 마지막 답변의 수동 생성 창을 연다. */
function drawLastReply() {
    const chat = getContext().chat || [];
    const index = chat.findLastIndex(message => !message.is_user && !message.is_system && String(message.mes || '').trim());
    if (index < 0) { toastr.info('그릴 답변이 없습니다.', '오토픽'); return; }
    void handleManualGenerate(index);
}

const quickPanel = createQuickPanel({
    getState: getUiState,
    actions: {
        settings: () => openAutopicSettings(),
        undo: () => styles.undo(),
        setEnabled: setGenerationEnabled,
        pickStyle,
        clearStyle: () => styles.clear(),
        openGallery: () => openStyleGallery(),
        setSize(name) {
            const nai = getNaiParams();
            if (!isDirect(nai)) return;
            nai.directSettings = { ...nai.directSettings, [nai.generationMode]: { ...nai.directSettings?.[nai.generationMode], ...RESOLUTION_PRESETS[name] } };
            persist();
            refreshNaiUI();
        },
        setSeedLock(locked) {
            getNaiParams().seedEnabled = locked;
            syncNaiSeedUi();
            persist();
        },
        setManualProfile(id) {
            getManualParams().profileId = id;
            persist();
            renderProfileSelect('#autopic_manual_profile', id);
        },
        draw: drawLastReply,
        reroll: () => void handleLastImageReroll(),
        openRecent: item => void openImageView(item.src, item.style),
        brokenRecent: src => void isMissingFile(src),
    },
});

async function offerBuiltInPromptPresetUpdateIfNeeded() {
    const settings = extension_settings[extensionName];
    if (!settings?.promptPresets) return;

    const needsStructuredUpdate = settings.structuredBlocksPromptVersion !== STRUCTURED_BLOCKS_PROMPT_VERSION;
    const needsStrictUpdate = settings.strictTagBlocksPromptVersion !== STRICT_TAG_BLOCKS_PROMPT_VERSION;
    const alreadyOffered = settings.builtInPromptUpdateOfferVersion === BUILT_IN_PROMPT_UPDATE_OFFER_VERSION;

    if ((!needsStructuredUpdate && !needsStrictUpdate) || alreadyOffered) {
        return;
    }

    const previousStructuredBlocksPrompt = settings.promptPresets["Structured Blocks"];
    const previousStrictTagBlocksPrompt = settings.promptPresets["Strict Tag Blocks"];

    const shouldOverwrite = await showPopup(
        '오토픽 기본 템플릿이 새로 바뀌었습니다.\n\n‘Structured Blocks’와 ‘Strict Tag Blocks’를 최신 내용으로 바꿀까요?\n\n직접 만든 다른 템플릿은 그대로 둡니다.',
        POPUP_TYPE.CONFIRM,
        '',
        { okButton: '최신으로 바꾸기', cancelButton: '그대로 두기' },
    );

    settings.builtInPromptUpdateOfferVersion = BUILT_IN_PROMPT_UPDATE_OFFER_VERSION;

    if (shouldOverwrite) {
        settings.promptPresets["Structured Blocks"] = STRUCTURED_BLOCKS_PROMPT;
        settings.promptPresets["Strict Tag Blocks"] = STRICT_TAG_BLOCKS_PROMPT;
        settings.structuredBlocksPromptVersion = STRUCTURED_BLOCKS_PROMPT_VERSION;
        settings.strictTagBlocksPromptVersion = STRICT_TAG_BLOCKS_PROMPT_VERSION;

        if (settings.promptInjection?.prompt === previousStructuredBlocksPrompt) {
            settings.promptInjection.prompt = STRUCTURED_BLOCKS_PROMPT;
        } else if (settings.promptInjection?.prompt === previousStrictTagBlocksPrompt) {
            settings.promptInjection.prompt = STRICT_TAG_BLOCKS_PROMPT;
        }

        toastr.success('기본 템플릿을 최신 내용으로 바꿨습니다.');
    } else {
        toastr.info('기본 템플릿을 그대로 두었습니다.');
    }

    persist();
}

async function loadSettings() {
    extension_settings[extensionName] = extension_settings[extensionName] || {};

    if (Object.keys(extension_settings[extensionName]).length === 0) {
        Object.assign(extension_settings[extensionName], defaultAutoPicSettings);
        extension_settings[extensionName].structuredBlocksPromptVersion = STRUCTURED_BLOCKS_PROMPT_VERSION;
        extension_settings[extensionName].strictTagBlocksPromptVersion = STRICT_TAG_BLOCKS_PROMPT_VERSION;
        extension_settings[extensionName].builtInPromptUpdateOfferVersion = BUILT_IN_PROMPT_UPDATE_OFFER_VERSION;
    } else {
        if (!extension_settings[extensionName].promptInjection) {
            extension_settings[extensionName].promptInjection = defaultAutoPicSettings.promptInjection;
        } else {
            const defaultPromptInjection = defaultAutoPicSettings.promptInjection;
            for (const key in defaultPromptInjection) {
                if (extension_settings[extensionName].promptInjection[key] === undefined) {
                    extension_settings[extensionName].promptInjection[key] = defaultPromptInjection[key];
                }
            }
        }
        if (extension_settings[extensionName].insertType === undefined) {
            extension_settings[extensionName].insertType = defaultAutoPicSettings.insertType;
        }
        if (extension_settings[extensionName].lastNonDisabledType === undefined) {
            extension_settings[extensionName].lastNonDisabledType = INSERT_TYPE.INLINE;
        }
        if (!extension_settings[extensionName].promptPresets) {
            extension_settings[extensionName].promptPresets = JSON.parse(JSON.stringify(defaultAutoPicSettings.promptPresets));
            extension_settings[extensionName].structuredBlocksPromptVersion = STRUCTURED_BLOCKS_PROMPT_VERSION;
            extension_settings[extensionName].strictTagBlocksPromptVersion = STRICT_TAG_BLOCKS_PROMPT_VERSION;
            extension_settings[extensionName].builtInPromptUpdateOfferVersion = BUILT_IN_PROMPT_UPDATE_OFFER_VERSION;
        }
        if (!extension_settings[extensionName].promptPresets["Structured Blocks"]) {
            extension_settings[extensionName].promptPresets["Structured Blocks"] = STRUCTURED_BLOCKS_PROMPT;
            extension_settings[extensionName].structuredBlocksPromptVersion = STRUCTURED_BLOCKS_PROMPT_VERSION;
        }
        if (!extension_settings[extensionName].promptPresets["Strict Tag Blocks"]) {
            extension_settings[extensionName].promptPresets["Strict Tag Blocks"] = STRICT_TAG_BLOCKS_PROMPT;
            extension_settings[extensionName].strictTagBlocksPromptVersion = STRICT_TAG_BLOCKS_PROMPT_VERSION;
        }
        extension_settings[extensionName].linkedPresets ??= {};
        extension_settings[extensionName].characterPrompts ??= {};
        // naiParams 초기화
        if (!extension_settings[extensionName].naiParams) {
            extension_settings[extensionName].naiParams = { ...NAI_DEFAULTS };
        } else {
            for (const [k, v] of Object.entries(NAI_DEFAULTS)) {
                if (extension_settings[extensionName].naiParams[k] === undefined)
                    extension_settings[extensionName].naiParams[k] = v;
            }
			// 구버전 호환: useNaiRescale이 없던 시절 저장된 경우 기본 false
			if (extension_settings[extensionName].naiParams.useNaiRescale === undefined) {
				extension_settings[extensionName].naiParams.useNaiRescale = false;
			}
			// 구버전 호환: useServerPlugin이 없던 시절 저장된 경우 기본 false
			if (extension_settings[extensionName].naiParams.useServerPlugin === undefined) {
				extension_settings[extensionName].naiParams.useServerPlugin = false;
			}
            if (extension_settings[extensionName].naiParams.useCharacterPositionsAiChoice === undefined) {
                extension_settings[extensionName].naiParams.useCharacterPositionsAiChoice = true;
            }
            // 구버전 호환: Vibe Transfer
            if (extension_settings[extensionName].naiParams.vibeEnabled === undefined) {
                extension_settings[extensionName].naiParams.vibeEnabled = false;
            }
            if (!Array.isArray(extension_settings[extensionName].naiParams.vibeImages)) {
                extension_settings[extensionName].naiParams.vibeImages = [];
            }
            // 구버전 호환: 레퍼런스 이미지 (Director Reference)
            if (extension_settings[extensionName].naiParams.refEnabled === undefined) {
                extension_settings[extensionName].naiParams.refEnabled = false;
            }
            if (typeof extension_settings[extensionName].naiParams.refImage !== 'string') {
                extension_settings[extensionName].naiParams.refImage = '';
            }
            if (typeof extension_settings[extensionName].naiParams.refStrength !== 'number') {
                extension_settings[extensionName].naiParams.refStrength = 1.0;
            }
            if (typeof extension_settings[extensionName].naiParams.refFidelity !== 'number') {
                extension_settings[extensionName].naiParams.refFidelity = 1.0;
            }
            if (typeof extension_settings[extensionName].naiParams.refMode !== 'string') {
                extension_settings[extensionName].naiParams.refMode = 'character&style';
            }
        }
        if (!extension_settings[extensionName].manualGeneration) {
            extension_settings[extensionName].manualGeneration = { ...MANUAL_DEFAULTS };
        } else {
            for (const [k, v] of Object.entries(MANUAL_DEFAULTS)) {
                if (extension_settings[extensionName].manualGeneration[k] === undefined) {
                    extension_settings[extensionName].manualGeneration[k] = v;
                }
            }
        }
    }
    if (!extension_settings[extensionName].promptPresets) {
        extension_settings[extensionName].promptPresets = {};
    }
    if (!extension_settings[extensionName].promptPresets["Structured Blocks"]) {
        extension_settings[extensionName].promptPresets["Structured Blocks"] = STRUCTURED_BLOCKS_PROMPT;
        extension_settings[extensionName].structuredBlocksPromptVersion = STRUCTURED_BLOCKS_PROMPT_VERSION;
    }
    if (!extension_settings[extensionName].promptPresets["Strict Tag Blocks"]) {
        extension_settings[extensionName].promptPresets["Strict Tag Blocks"] = STRICT_TAG_BLOCKS_PROMPT;
        extension_settings[extensionName].strictTagBlocksPromptVersion = STRICT_TAG_BLOCKS_PROMPT_VERSION;
    }
    updateUI();
    // 로드 시 서버 즐겨찾기 상태를 현재 vibe 목록 기준으로 재동기화 (이전 누수/꼬임 정리)
    syncFavoritesToServer(true);
}

function scheduleBuiltInPromptPresetUpdateOffer() {
    setTimeout(async () => {
        try {
            await offerBuiltInPromptPresetUpdateIfNeeded();
            updateUI();
        } catch (error) {
            console.warn('[AutoPic] Failed to show built-in prompt update offer:', error);
        }
    }, 500);
}


async function createSettings(settingsHtml) {
    if (!$('#autopic_settings_container').length) {
        $('#extensions_settings2').append(
            '<div id="autopic_settings_container" class="extension_container ap-root"></div>',
        );
    }

    $('#autopic_settings_container').empty().append(settingsHtml);
    bindCharacterPromptFiles();
    bindManualPresetSelection(document.getElementById('autopic_manual_preset'), {
        getManualParams, getContext, save: saveSettingsDebounced,
    });


    $('#autopic_settings_container .ap-tab').on('click', function () { selectSettingsTab(this.dataset.tab); });
    $('.ap-tabs').on('keydown', function (event) {
        const step = { ArrowRight: 1, ArrowLeft: -1 }[event.key];
        if (!step) return;
        const tabs = [...this.children], next = tabs[(tabs.indexOf(document.activeElement) + step + tabs.length) % tabs.length];
        event.preventDefault();
        selectSettingsTab(next.dataset.tab);
        next.focus();
    });

    $('#autopic_enabled').on('change', function () { setGenerationEnabled(this.checked); });
    $('#autopic_insert_type').on('click', '[data-insert]', function () {
        const settings = extension_settings[extensionName];
        settings.lastNonDisabledType = this.dataset.insert;
        if (settings.insertType !== INSERT_TYPE.DISABLED) settings.insertType = this.dataset.insert;
        persist();
    });
    $('#autopic_quick_enabled').on('change', function () {
        extension_settings[extensionName].quickButton = this.checked;
        persist();
    });
    $('#autopic_settings_container').on('change', '[data-wand]', function () {
        const others = wandHidden().filter(id => id !== this.dataset.wand);
        extension_settings[extensionName].wandHidden = this.checked ? others : [...others, this.dataset.wand];
        persist();
        placeWandButtons();
    });
    $('#autopic_recent_enabled').on('change', function () {
        extension_settings[extensionName].showRecent = this.checked;
        persist();
    });
    $('#autopic_quick_profile_enabled').on('change', function () {
        extension_settings[extensionName].showQuickProfile = this.checked;
        persist();
    });
    $('.ap-theme').on('click', function () {
        extension_settings[extensionName].theme = this.dataset.theme;
        applyTheme(this.dataset.theme);
        persist();
    });

    // ── 그림체 ──────────────────────────────────────────────
    const styleStatus = (text, error = false) => $('#nai_style_status').text(text).prop('hidden', !text).toggleClass('is-error', error);
    const runStyleAction = async (work, message) => {
        try { await work(); styleStatus(message || ''); }
        catch (error) { styleStatus(error.message, true); }
    };
    const styleActions = {
        update: [() => styles.update(), '바뀐 값을 저장했습니다.'],
        revert: [() => styles.revert()],
        rename: [() => styles.rename()],
        remove: [() => styles.remove()],
    };
    $('#tab-gen-style').on('click', '[data-style-action]', function () { void runStyleAction(...styleActions[this.dataset.styleAction]); });
    $('#autopic_style_undo button').on('click', () => runStyleAction(() => styles.undo()));
    $('#autopic_style_new').on('submit', function (event) {
        event.preventDefault();
        const input = $('#nai_style_name'), name = String(input.val()).trim();
        void runStyleAction(() => { styles.create(name); input.val(''); }, `‘${name}’을(를) 저장했습니다.`);
    });

    $('#prompt_injection_enabled').on('change', function () {
        extension_settings[extensionName].promptInjection.enabled = $(this).prop('checked');
        persist();
    });
    $('#autopic_manual_enabled').on('change', function () {
        getManualParams().enabled = $(this).prop('checked');
        persist();
        initializeAllManualButtons();
    });
    $('#autopic_manual_profile').on('change', function () {
        getManualParams().profileId = String($(this).val() || '');
        persist();
    });
    $('#autopic_manual_max_tokens').on('input', function () {
        const value = Number($(this).val());
        getManualParams().maxTokens = Number.isFinite(value) && value > 0 ? value : MANUAL_DEFAULTS.maxTokens;
        persist();
    });
    $('#autopic_manual_template_save').on('click', () => {
        const value = String($('#autopic_manual_template').val() || '').trim();
        if (!value) return toastr.warning('수동 생성 지시문을 입력해 주세요.');
        getManualParams().template = value;
        loadEditor('#autopic_manual_template', value, true);
        persist();
        toastr.success('수동 생성 전용 지시문을 저장했습니다.');
    });
    $('#autopic_manual_template_reset').on('click', () => {
        getManualParams().template = MANUAL_GENERATION_PROMPT;
        loadEditor('#autopic_manual_template', MANUAL_GENERATION_PROMPT, true);
        persist();
    });
    $('#autopic_outfit_template_save').on('click', () => {
        extension_settings[extensionName].outfitPromptTemplate = String($('#autopic_outfit_template').val() || '').trim();
        loadEditor('#autopic_outfit_template', extension_settings[extensionName].outfitPromptTemplate, true);
        persist();
        toastr.success('옷차림 프롬프트 템플릿을 저장했습니다.');
    });
    $('#autopic_outfit_template_reset').on('click', () => {
        extension_settings[extensionName].outfitPromptTemplate = OUTFIT_PROMPT;
        loadEditor('#autopic_outfit_template', OUTFIT_PROMPT, true);
        persist();
    });
    $('#add_char_folder_btn').on('click', () => void characterFolders.add());
    $('#autopic_move_persona').on('click', movePersonaAppearances);
    $('#autopic_tag_character').on('click', () => void openCharacterTagger());
    $('#autopic_appearance_image').on('click', () => $('#autopic_appearance_image_file').trigger('click'));
    $('#autopic_appearance_image_file').on('change', function () { const file = this.files?.[0]; this.value = ''; void openAppearanceImport(file); });
    $('#autopic_tagging_save').on('click', () => {
        const value = String($('#autopic_tagging_template').val() || '').trim();
        if (!value) return toastr.warning('외형 뽑기 지시문을 입력해 주세요.');
        getTaggingParams().template = value;
        loadEditor('#autopic_tagging_template', value, true);
        persist();
        toastr.success('외형 뽑기 지시문을 저장했습니다.');
    });
    $('#autopic_tagging_reset').on('click', () => {
        getTaggingParams().template = CHARACTER_TAG_PROMPT;
        loadEditor('#autopic_tagging_template', CHARACTER_TAG_PROMPT, true);
        persist();
    });
    for (const [placement, defaultPrompt] of Object.entries(MANUAL_PLACEMENT_PROMPTS)) {
        const id = `#autopic_manual_placement_${placement}`;
        $(id + '_save').on('click', () => {
            const prompt = String($(id).val() || '').trim();
            if (!prompt) return toastr.warning('삽화 배치 지시문을 입력해 주세요.');
            const manual = getManualParams();
            manual.placementTemplates = { ...manual.placementTemplates, [placement]: prompt };
            loadEditor(id, prompt, true);
            persist();
            toastr.success('삽화 배치 지시문을 저장했습니다.');
        });
        $(id + '_reset').on('click', () => {
            const manual = getManualParams();
            manual.placementTemplates = { ...manual.placementTemplates, [placement]: defaultPrompt };
            loadEditor(id, defaultPrompt, true);
            persist();
        });
    }

    $('#prompt_injection_text').on('input', function () {
        const settings = extension_settings[extensionName], { promptInjection, promptPresets } = settings, currentVal = $(this).val();
        const linked = settings.linkedPresets[getCharacterPromptOwner()?.avatar];
        // 전용 템플릿을 보며 고칠 때만 그 템플릿에 쓴다. 다른 템플릿을 골라 고치는 것은 공통 지시문이다.
        if (linked && promptPresets[linked] !== undefined && $('#prompt_preset_select').val() === linked) {
            if (settings.activePromptPreset === linked && promptInjection.prompt === promptPresets[linked]) promptInjection.prompt = currentVal;
            promptPresets[linked] = currentVal;
        } else promptInjection.prompt = currentVal;

        persist();
        renderPromptStatus();
    });

    $('#prompt_preset_select').on('change', function() {
        const selectedKey = $(this).val();
        if (!selectedKey) return;

        const presets = extension_settings[extensionName].promptPresets;
        if (presets && presets[selectedKey] !== undefined) {
            const content = presets[selectedKey];
            rememberCommonPrompt();
            $('#prompt_injection_text').val(content);
            extension_settings[extensionName].promptInjection.prompt = content;
            extension_settings[extensionName].activePromptPreset = selectedKey;
            persist();
            renderPromptStatus();
        }
    });
    $('#add_new_prompt_preset').on('click', async function() {
        const name = String(await showPopup(popupText('새 템플릿 이름 (지금 내용을 복사해서 시작합니다)'), POPUP_TYPE.INPUT, '', { okButton: '만들기', cancelButton: '취소' }) || '').trim();
        if (!name) return;
        createPromptPreset(name);
    });

    $('#rename_prompt_preset').on('click', async function() {
        const oldName = $('#prompt_preset_select').val();
        if (!oldName) {
            toastr.warning("수정할 템플릿을 먼저 선택해주세요.");
            return;
        }

        const newName = await showPopup(
            popupText(`‘${oldName}’의 새 이름`),
            POPUP_TYPE.INPUT,
            oldName,
            { okButton: '변경', cancelButton: '취소' },
        );

        if (newName && newName.trim() && newName.trim() !== oldName) {
            const cleanNewName = newName.trim();
            if (extension_settings[extensionName].promptPresets[cleanNewName] !== undefined) {
                toastr.error('이미 존재하는 이름입니다.');
                return;
            }
            const content = extension_settings[extensionName].promptPresets[oldName];

            extension_settings[extensionName].promptPresets[cleanNewName] = content;
            delete extension_settings[extensionName].promptPresets[oldName];

            const linked = extension_settings[extensionName].linkedPresets;
            for (const avatar in linked) {
                if (linked[avatar] === oldName) linked[avatar] = cleanNewName;
            }
            if (extension_settings[extensionName].activePromptPreset === oldName) extension_settings[extensionName].activePromptPreset = cleanNewName;

            persist();
            renderCharacterLinkUI();
            updatePresetSelect(cleanNewName);
            toastr.success("템플릿 이름이 변경되었습니다.");
        }
    });

    $('#save_prompt_preset').on('click', async function() {
        const currentPrompt = $('#prompt_injection_text').val();
        if (!currentPrompt || !currentPrompt.trim()) {
            toastr.warning("내용이 비어있습니다.");
            return;
        }

        const selectedKey = $('#prompt_preset_select').val();

        if (selectedKey) {
            extension_settings[extensionName].promptPresets[selectedKey] = currentPrompt;
            persist();
            renderPromptStatus();
            toastr.success(`'${selectedKey}' 저장 완료`);
        } else {
            const name = String(await showPopup(popupText('새 템플릿 이름'), POPUP_TYPE.INPUT, '', { okButton: '저장', cancelButton: '취소' }) || '').trim();
            if (name) createPromptPreset(name);
        }
    });

    $('#delete_prompt_preset').on('click', async function() {
        const selectedKey = $('#prompt_preset_select').val();
        if (!selectedKey) {
            toastr.warning("삭제할 템플릿을 선택해주세요.");
            return;
        }
        const confirm = await showPopup(
            popupText(`템플릿 ‘${selectedKey}’을(를) 삭제할까요? 이 템플릿을 쓰던 곳은 공통 지시문이나 기본 지시문으로 돌아갑니다.`),
            POPUP_TYPE.CONFIRM, '', { okButton: '삭제', cancelButton: '취소' },
        );
        if (confirm) {
            const settings = extension_settings[extensionName];
            const wasCommon = settings.activePromptPreset === selectedKey || settings.promptInjection.prompt === settings.promptPresets[selectedKey];
            delete settings.promptPresets[selectedKey];
            for (const avatar of Object.keys(settings.linkedPresets)) if (settings.linkedPresets[avatar] === selectedKey) delete settings.linkedPresets[avatar];
            // 공통 지시문으로 쓰던 템플릿이면 기본으로 돌린다. 빈 지시문으로 남기면 자동 생성이 이유 없이 멈춘 것처럼 보인다.
            if (wasCommon) {
                settings.promptInjection.prompt = STRUCTURED_BLOCKS_PROMPT;
                settings.activePromptPreset = 'Structured Blocks';
            }
            persist();
            renderCharacterLinkUI();
            toastr.success('템플릿을 삭제했습니다.');
        }
    });

    $('#gen-save-char-link-btn').on('click', onSaveCharLink);
    $('#gen-remove-char-link-btn').on('click', onRemoveCharLink);
    $('#gen-linked-details').on('toggle', function () { if (this.open) renderAllLinkedPresetsList(); });
    $('#gen-storage-details').on('toggle', function () { if (this.open) renderStorageManagementList(); });

    $('#prompt_injection_regex').on('input', function () {
        extension_settings[extensionName].promptInjection.regex = $(this).val();
        persist();
    });

    $('#prompt_injection_position').on('change', function () {
        extension_settings[extensionName].promptInjection.position = $(this).val();
        persist();
    });

    $('#prompt_injection_depth').on('input', function () {
        const value = parseInt(String($(this).val()));
        extension_settings[extensionName].promptInjection.depth = isNaN(value) ? 0 : value;
        persist();
    });

    // ── NAI cfg_rescale 바인딩 ────────────────────────────────
    bindDirectSettings(getNaiParams, persist, refreshNaiUI, scheduleUiSync);
	$('#nai_use_server_plugin').on('change', function() {
		const enabled = $(this).prop('checked');
		const nai = getNaiParams();

		nai.useServerPlugin = enabled;
		nai.useNaiRescale = enabled;

		setSectionEnabled('#nai_plugin_options', enabled);

		persist();
	});

	$('#nai_cfg_rescale').on('input', function() {
		const val = parseFloat($(this).val());
		getNaiParams().cfg_rescale = isNaN(val) ? 0 : val;
		$('#nai_cfg_rescale_display').text(getNaiParams().cfg_rescale.toFixed(2));
		persist();
	});
    $('#nai_seed_enabled').on('change', function() {
        getNaiParams().seedEnabled = $(this).prop('checked');
        persist();
    });
    $('#nai_seed_value').on('input', function() {
        const value = String($(this).val() ?? '').trim();
        getNaiParams().seed = value;
        persist();
    });
    $('#nai_seed_clear_btn').on('click', function(e) {
        e.preventDefault();
        const nai = getNaiParams();
        nai.seed = '';
        nai.seedEnabled = false;
        $('#nai_seed_value').val('');
        $('#nai_seed_enabled').prop('checked', false);
        persist();
    });
    $('#nai_character_positions_ai_choice').on('change', function() {
        getNaiParams().useCharacterPositionsAiChoice = $(this).prop('checked');
        syncCharacterPositionVisibility(getNaiParams());
        persist();
    });
    // ─────────────────────────────────────────────────────────

    // ── Vibe Transfer 바인딩 ──────────────────────────────────
    $('#nai_vibe_enabled').on('change', function() {
        const enabled = $(this).prop('checked');
        const nai = getNaiParams();
        nai.vibeEnabled = enabled;
        // Vibe와 레퍼런스는 동시에 쓸 수 없음 → 켜면 반대쪽 끔
        if (enabled && nai.refEnabled) {
            nai.refEnabled = false;
            toastr.info('레퍼런스와 Vibe는 함께 사용할 수 없어 레퍼런스를 껐습니다.');
        }
        persist();
        updateUI();
    });

    $(document).on('click', '#nai_vibe_add_btn', function() {
        const $input = $('<input type="file" accept="image/*">');
        $input.on('change', function(e) {
            const file = e.target.files?.[0];
            if (!file) return;
            const reader = new FileReader();
            reader.onload = function(ev) {
                const fullDataUrl = ev.target.result;
                // data:image/xxx;base64, 부분 제거
                const base64 = fullDataUrl.split(',')[1];
                if (!base64) return;
                const nai = getNaiParams();
                if (!Array.isArray(nai.vibeImages)) nai.vibeImages = [];
                if (isDirect(nai) && nai.vibeImages.length >= 16) {
                    toastr.warning('Vibe 이미지는 최대 16장입니다.');
                    return;
                }
                nai.vibeImages.push({ base64, infoExtracted: isDirect(nai) ? 0.7 : 1.0, strength: 0.6 });
                persist();
                renderVibeImageList();
            };
            reader.readAsDataURL(file);
        });
        $input.trigger('click');
    });

    $(document).on('click', '.nai-vibe-remove-btn', function() {
        const idx = parseInt($(this).data('idx'));
        const nai = getNaiParams();
        if (Array.isArray(nai.vibeImages)) {
            const wasFavorite = !!nai.vibeImages[idx]?.favorite;
            nai.vibeImages.splice(idx, 1);
            persist();
            renderVibeImageList();
            // 즐겨찾기였던 항목을 삭제했으면 서버 즐겨찾기 목록도 정리
            if (wasFavorite) syncFavoritesToServer(true);
        }
    });

    $(document).on('input', '.nai-vibe-info-slider', function() {
        const idx = parseInt($(this).data('idx'));
        const val = parseFloat($(this).val());
        const nai = getNaiParams();
        if (nai.vibeImages?.[idx]) {
            nai.vibeImages[idx].infoExtracted = isNaN(val) ? 1.0 : val;
            $(this).closest('.nai-vibe-item').find('.nai-vibe-info-display').text(val.toFixed(2));
            persist();
        }
    });

    $(document).on('input', '.nai-vibe-strength-slider', function() {
        const idx = parseInt($(this).data('idx'));
        const val = parseFloat($(this).val());
        const nai = getNaiParams();
        if (nai.vibeImages?.[idx]) {
            nai.vibeImages[idx].strength = isNaN(val) ? 0.6 : val;
            $(this).closest('.nai-vibe-item').find('.nai-vibe-strength-display').text(val.toFixed(2));
            persist();
        }
    });

    // 별표(즐겨찾기) 토글
    $(document).on('click', '.nai-vibe-fav-btn', async function() {
        const idx = parseInt($(this).data('idx'));
        const nai = getNaiParams();
        const vibe = nai.vibeImages?.[idx];
        if (!vibe?.base64) return;
        await toggleVibeFavorite(idx);
    });
    // ─────────────────────────────────────────────────────────

    // ── 레퍼런스 이미지 (Director Reference) 바인딩 ───────────
    $('#nai_ref_enabled').on('change', function() {
        const enabled = $(this).prop('checked');
        const nai = getNaiParams();
        nai.refEnabled = enabled;
        // Vibe와 레퍼런스는 동시에 쓸 수 없음 → 켜면 반대쪽 끔
        if (enabled && nai.vibeEnabled) {
            nai.vibeEnabled = false;
            toastr.info('Vibe와 레퍼런스는 함께 사용할 수 없어 Vibe를 껐습니다.');
        }
        persist();
        updateUI();
    });

    $('#nai_ref_add_btn').on('click', () => $('#nai_ref_file').trigger('click'));
    $('#nai_ref_file').on('change', async function () {
        const files = [...this.files], nai = getNaiParams();
        this.value = '';
        for (const file of files) {
            if (nai.refImages.length >= 16) { toastr.warning('참조 이미지는 최대 16장입니다.', '오토픽'); break; }
            try { await addReferenceFile(nai, file, saveBase64AsFile); }
            catch (error) { toastr.error(error.message, '오토픽'); }
        }
        persist();
        refreshNaiUI();
    });
    // ─────────────────────────────────────────────────────────

    updateUI();
}

/**
 * vibe 즐겨찾기(별표) 토글. 서버에 /favorite-vibe 또는 /unfavorite-vibe 호출 후
 * 성공하면 naiParams.vibeImages[idx].favorite 에 반영한다.
 */
async function toggleVibeFavorite(idx) {
    const nai = getNaiParams();
    const vibe = nai.vibeImages?.[idx];
    if (!vibe?.base64) return;

    const turningOn = !vibe.favorite;

    // 켜는 경우 로컬에서 4개 제한 선체크
    if (turningOn) {
        const favCount = nai.vibeImages.filter(v => v?.favorite).length;
        if (favCount >= 4) {
            toastr.warning('즐겨찾기는 최대 4개까지 가능합니다.');
            return;
        }
    }

    // 로컬 토글 후 "현재 즐겨찾기된 전체 목록"을 서버와 동기화 (해제/삭제 누수 방지)
    vibe.favorite = turningOn;
    const ok = await syncFavoritesToServer();
    if (!ok) {
        vibe.favorite = !turningOn;   // 실패 시 롤백
        return;
    }
    persist();
    renderVibeImageList();
    toastr.success(turningOn ? '즐겨찾기에 추가했습니다 (재시작해도 Anlas 유지).' : '즐겨찾기를 해제했습니다.');
}

/**
 * 현재 즐겨찾기로 표시된 vibe 이미지 목록을 서버에 통째로 동기화한다.
 * 서버는 이 목록을 정답으로 삼아 즐겨찾기 집합을 교체하므로, 삭제/해제 누수가 없다.
 * @returns {Promise<boolean>} 성공 여부
 */
async function syncFavoritesToServer(silent = false) {
    const nai = getNaiParams();
    const images = (Array.isArray(nai.vibeImages) ? nai.vibeImages : [])
        .filter(v => v?.favorite && v?.base64)
        .map(v => v.base64);
    try {
        const res = await fetch('/api/plugins/autopic/sync-favorites', {
            method: 'POST',
            headers: getRequestHeaders(),   // ★ CSRF 토큰 포함
            body: JSON.stringify({ images }),
        });
        const json = await res.json().catch(() => ({}));
        if (!res.ok || !json?.ok) {
            if (!silent) toastr.warning(json?.message || `즐겨찾기 동기화 실패 (${res.status})`);
            return false;
        }
        return true;
    } catch (err) {
        console.warn('[AutoPic] 즐겨찾기 동기화 실패:', err);
        if (!silent) toastr.error('즐겨찾기 요청에 실패했습니다.');
        return false;
    }
}

/** -------------------------------------------------------
 * 캐릭터 연동 로직
 * ------------------------------------------------------- */

/** 이 봇에서 다른 템플릿을 고르기 전의 공통 지시문. 고른 것을 이 봇에만 연결하면 되돌린다. */
let commonBeforePick = null;
function rememberCommonPrompt() {
    const { promptInjection, activePromptPreset } = extension_settings[extensionName];
    commonBeforePick ??= { prompt: promptInjection.prompt, preset: activePromptPreset };
}

function getLinkedPreset(avatar) {
    const settings = extension_settings[extensionName];
    const name = settings.linkedPresets?.[avatar];
    return name && settings.promptPresets[name] ? name : '';
}

function renderPromptStatus() {
    const settings = extension_settings[extensionName];
    const character = getCharacterPromptOwner();
    const selected = String($('#prompt_preset_select').val() || '');
    const linked = character && getLinkedPreset(character.avatar);
    const modified = selected && settings.promptPresets[selected] !== $('#prompt_injection_text').val();
    const text = linked ? (selected === linked ? `${character.name}에 연결됨` : `${character.name}은(는) ‘${linked}’ 사용 중`) : modified ? '수정됨 · 저장 안 함' : selected ? '사용 중' : '저장 안 한 내용';
    $('#prompt_edit_status').text(text).toggleClass('is-warn', !linked && (!!modified || !selected)).toggleClass('is-on', !!linked || (!!selected && !modified));
}

function createPromptPreset(name) {
    const settings = extension_settings[extensionName];
    if (settings.promptPresets[name] !== undefined) { toastr.error('이미 존재하는 이름입니다.'); return; }
    rememberCommonPrompt();
    settings.promptPresets[name] = settings.promptInjection.prompt = String($('#prompt_injection_text').val() || '');
    settings.activePromptPreset = name;
    persist();
    updatePresetSelect(name);
    toastr.success(`새 템플릿 '${name}'을(를) 만들었습니다.`);
}

function renderCharacterLinkUI() {
    const character = getCharacterPromptOwner();
    const $info = $('#gen-char-link-info-area');
    $('#gen-save-char-link-btn').prop('disabled', !character);
    const linkedPreset = character && getLinkedPreset(character.avatar);
    $('#gen-remove-char-link-btn').prop('hidden', !linkedPreset);

    if (!character) {
        $info.text('캐릭터와 대화를 시작하면 전용 지시문을 연결할 수 있습니다.');
    } else $info.text(linkedPreset
        ? `${character.name}에게는 항상 ‘${linkedPreset}’ 템플릿을 씁니다.`
        : `${character.name}에게 연결된 템플릿이 없습니다. 위에서 고른 지시문을 씁니다.`);
    if ($('#prompt_injection_text').is(':focus')) return;
    // 전용 템플릿은 칸에 보여 주기만 한다. 공통 지시문에 옮겨 적으면 연결하지 않은 봇까지 그 지시문을 쓰게 된다.
    const { promptPresets, promptInjection } = extension_settings[extensionName];
    $('#prompt_injection_text').val(linkedPreset ? promptPresets[linkedPreset] : promptInjection.prompt);
    updatePresetSelect(linkedPreset || null);
}


const vibePreviewCache = new WeakMap();
function renderVibeImageList() {
    const $list = $('#nai_vibe_list');
    if (!$list.length) return;

    const nai = getNaiParams();
    const images = Array.isArray(nai.vibeImages) ? nai.vibeImages : [];

    const previous = vibePreviewCache.get($list[0]);
    const keys = ['base64', 'infoExtracted', 'strength', 'favorite'];
    if (previous?.length === images.length && images.every((v, i) => keys.every(k => v[k] === previous[i][k]))) return;
    vibePreviewCache.set($list[0], images.map(v => Object.fromEntries(keys.map(k => [k, v[k]]))));
    $list.empty();

    if (images.length === 0) {
        $list.append('<p class="ap-empty">등록한 Vibe 이미지가 없습니다.</p>');
        return;
    }

    images.forEach((vibe, idx) => {
        const infoVal = typeof vibe.infoExtracted === 'number' ? vibe.infoExtracted : 1.0;
        const strengthVal = typeof vibe.strength === 'number' ? vibe.strength : 0.6;
        const isFav = !!vibe.favorite;
        $list.append(`
            <div class="nai-vibe-item">
                ${vibe.base64 ? `<img loading="lazy" decoding="async" alt="Vibe 이미지 ${idx + 1}" src="data:image/png;base64,${vibe.base64}">` : ''}
                <div class="ap-vibe-fields">
                    <div class="ap-title-row"><strong>Vibe ${idx + 1}</strong>
                        <div class="ap-button-row">
                            <button type="button" class="nai-vibe-fav-btn ap-icon-button" data-idx="${idx}" aria-pressed="${isFav}" title="즐겨찾기 (재시작해도 Anlas 유지, 최대 4개)" aria-label="즐겨찾기"><i class="${isFav ? 'fa-solid' : 'fa-regular'} fa-star" aria-hidden="true"></i></button>
                            <button type="button" class="nai-vibe-remove-btn ap-icon-button ap-danger" data-idx="${idx}" title="삭제" aria-label="Vibe ${idx + 1} 삭제"><i class="fa-solid fa-trash-can" aria-hidden="true"></i></button>
                        </div>
                    </div>
                    <div class="ap-title-row"><span>정보 추출</span><span class="nai-vibe-info-display ap-value">${infoVal.toFixed(2)}</span></div>
                    <input type="range" class="nai-vibe-info-slider ap-range" data-idx="${idx}" min="0" max="1" step="0.01" value="${infoVal}" aria-label="Vibe ${idx + 1} 정보 추출">
                    <div class="ap-title-row"><span>강도</span><span class="nai-vibe-strength-display ap-value">${strengthVal.toFixed(2)}</span></div>
                    <input type="range" class="nai-vibe-strength-slider ap-range" data-idx="${idx}" min="0" max="1" step="0.01" value="${strengthVal}" aria-label="Vibe ${idx + 1} 강도">
                </div>
            </div>
        `);
    });
}

function getCharacterPromptOwner() {
    const card = currentCharacter();
    return card ? { avatar: card.avatar, name: card.name, card } : null;
}

const characterFolders = createFolders({
    ...folderDialogs,
    describe: items => items.map(item => ({ name: item.name?.trim() || '이름 없음' })),
    pickItems: options => pickFolderItems({ ...options, what: '캐릭터', fallbackIcon: 'fa-user' }),
    getFolders: () => extension_settings[extensionName].characterFolders?.[getCharacterPromptOwner()?.avatar] ?? [],
    setFolders: list => { (extension_settings[extensionName].characterFolders ??= {})[getCharacterPromptOwner().avatar] = list; },
    getItems: () => extension_settings[extensionName].characterPrompts?.[getCharacterPromptOwner()?.avatar] ?? [],
    changed: () => { persist(); renderCharacterPrompts({ force: true }); },
});

function bindCharacterPromptFiles() {
    const input = document.getElementById('autopic_character_prompt_file');
    if (!input) return;
    let owner;
    let importing = false;

    $('#export_char_prompts_btn').on('click', () => {
        const character = getCharacterPromptOwner();
        if (!character) return;
        const entries = extension_settings[extensionName].characterPrompts?.[character.avatar] ?? [];
        try {
            const name = (character.name || 'character').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_');
            const names = new Map(characterFolders.list().map(folder => [folder.id, folder.name]));
            download(serializeCharacterPrompts(entries.map(entry => ({ ...entry, folder: names.get(entry.folder) }))), `${name}-autopic-prompts.json`, 'application/json');
        } catch (error) {
            toastr.error(error.message);
        }
    });

    $('#import_char_prompts_btn').on('click', () => {
        if (importing) return;
        owner = getCharacterPromptOwner();
        if (owner) input.click();
    });
    input.addEventListener('change', async () => {
        const file = input.files?.[0];
        input.value = '';
        if (!file || !owner || importing) return;
        const { avatar, name } = owner;
        const assertOwner = () => {
            if (getCharacterPromptOwner()?.avatar !== avatar) throw new Error('캐릭터가 바뀌었습니다. 해당 캐릭터를 선택해 다시 가져와 주세요.');
        };
        importing = true;
        try {
            const entries = parseCharacterPromptFile(await file.text());
            assertOwner();
            const currentEntries = extension_settings[extensionName].characterPrompts?.[avatar] ?? [];
            const before = JSON.stringify(currentEntries);
            const message = document.createElement('div');
            message.textContent = `${name || avatar}에 프롬프트 ${entries.length}개를 가져옵니다. 기존 ${currentEntries.length}개 뒤에 추가하거나 기존 목록을 교체할 수 있습니다.`;
            const choice = await showPopup(message, POPUP_TYPE.CONFIRM, '', {
                okButton: false,
                cancelButton: '취소',
                defaultResult: POPUP_RESULT.NEGATIVE,
                customButtons: [
                    { text: '기존 목록에 추가', result: POPUP_RESULT.CUSTOM1 },
                    { text: '기존 목록 교체', result: POPUP_RESULT.CUSTOM2 },
                ],
            });
            if (choice !== POPUP_RESULT.CUSTOM1 && choice !== POPUP_RESULT.CUSTOM2) return;
            assertOwner();
            const table = extension_settings[extensionName].characterPrompts ??= {};
            const current = table[avatar] ?? [];
            if (choice === POPUP_RESULT.CUSTOM2 && JSON.stringify(current) !== before) {
                throw new Error('기존 목록이 바뀌었습니다. 파일을 다시 선택해 주세요.');
            }
            // 파일에는 폴더 이름이 들어 있다. 같은 이름의 폴더가 있으면 거기에 넣는다.
            for (const entry of entries) {
                if (entry.folder) entry.folder = characterFolders.list().find(folder => folder.name === entry.folder)?.id ?? characterFolders.create(entry.folder);
            }
            table[avatar] = choice === POPUP_RESULT.CUSTOM1 ? [...current, ...entries] : entries;
            persist();
            renderCharacterPrompts({ force: true });
            toastr.success(`캐릭터 외형 프롬프트 ${entries.length}개를 가져왔습니다.`);
        } catch (error) {
            toastr.error(error.message);
        } finally {
            importing = false;
        }
    });
}

/** 3.3~3.6에는 페르소나 외형을 따로 저장했다. 남아 있으면 지금 봇의 목록으로 옮길 수 있게 한다. */
function oldPersonaAppearances() {
    const key = PERSONA_KEY + user_avatar;
    return { key, entries: extension_settings[extensionName].characterPrompts?.[key] ?? [] };
}
function movePersonaAppearances() {
    const owner = getCharacterPromptOwner(), { key, entries } = oldPersonaAppearances();
    if (!owner || !entries.length) return;
    const settings = extension_settings[extensionName], list = settings.characterPrompts[owner.avatar] ??= [];
    const nameOf = item => String(item.name || '').trim().toLocaleLowerCase(), used = new Set(list.map(nameOf));
    // 같은 이름이 이미 있으면 지우지 않고 꺼 둔 채로 넣는다.
    for (const item of entries) list.push(nameOf(item) && used.has(nameOf(item)) ? { ...item, enabled: false } : item);
    const folders = settings.characterFolders?.[key];
    if (folders?.length) settings.characterFolders[owner.avatar] = [...characterFolders.list(), ...folders];
    delete settings.characterPrompts[key];
    delete settings.characterFolders?.[key];
    persist();
    renderCharacterPrompts({ force: true });
    toastr.success(`${entries.length}개를 이 봇의 외형 목록으로 옮겼습니다.`, '오토픽');
}

function renderCharacterPrompts({ force = false } = {}) {

    if (!force && $('#char_prompts_list textarea:focus').length > 0) return;

    const character = getCharacterPromptOwner();
    const $list = $('#char_prompts_list');
    
    if (!$list.length) return;

    $list.empty();

    const leftover = oldPersonaAppearances().entries.length;
    $('#autopic_old_persona').prop('hidden', !character || !leftover).find('span').text(`예전 ‘내 페르소나’ 칸에 저장한 외형 ${leftover}개가 남아 있습니다.`);
    $('#export_char_prompts_btn, #import_char_prompts_btn, #autopic_tag_character, #autopic_appearance_image, #add_char_folder_btn').prop('disabled', !character);
    if (!character) {
        $list.append(`<p class="ap-empty">캐릭터와 대화를 시작하면 등록할 수 있습니다.</p>`);
        $('#add_char_prompt_btn').prop('disabled', true);
        return;
    }
    
    $('#add_char_prompt_btn').prop('disabled', false);

    const avatarFile = character.avatar;
    
    if (!extension_settings[extensionName].characterPrompts) {
        extension_settings[extensionName].characterPrompts = {};
    }
    
    const charData = extension_settings[extensionName].characterPrompts[avatarFile] || [];

    const folders = characterFolders.list();
    const folderOptions = folders.map(folder => `<option value="${escapeHtmlAttribute(folder.id)}">${escapeHtmlAttribute(folder.name)}</option>`).join('');

    if (charData.length === 0) {
        $list.append('<p class="ap-empty">아직 등록한 외형이 없습니다. AI로 뽑거나 ‘추가’를 눌러 직접 적어 주세요.</p>');
    }

    const cells = charData.map((item, index) => {
        const field = (label, className, key, rows, placeholder) => `
            <label class="ap-field">${label}<textarea class="ap-input ${className}" data-index="${index}" rows="${rows}" placeholder="${placeholder}">${escapeHtmlAttribute(item[key] || '')}</textarea></label>`;
        const html = `
            <div class="char-prompt-item">
                <div class="ap-char-head">
                    <input class="ap-input char-name-input" data-index="${index}" value="${escapeHtmlAttribute(item.name || '')}" placeholder="이름 (AI가 부를 이름)" aria-label="캐릭터 ${index + 1} 이름">
                    <label class="ap-toggle-box"><input type="checkbox" class="char-enabled-checkbox ap-toggle" role="switch" data-index="${index}" title="그림에 사용" aria-label="캐릭터 ${index + 1} 사용" ${item.enabled !== false ? 'checked' : ''}><span class="ap-switch" aria-hidden="true"></span></label>
                    <button type="button" class="remove-char-prompt-btn ap-icon-button ap-danger" data-index="${index}" title="삭제" aria-label="캐릭터 ${index + 1} 삭제"><i class="fa-solid fa-trash-can" aria-hidden="true"></i></button>
                </div>
                <div class="ap-stack">
                    ${folders.length ? `<label class="ap-row">폴더<select class="ap-input char-folder-select" data-index="${index}"><option value="">폴더 없음</option>${folderOptions}</select></label>` : ''}
                    ${field('외형 태그', 'char-prompt-input', 'prompt', 3, '머리·눈·체형 등 항상 붙는 태그')}
                    ${field('기본 의상', 'char-clothing-input', 'clothing', 1, '옷과 장신구만 적기')}
                    ${field('제외할 태그 (UC)', 'char-uc-input', 'uc', 1, '선택 사항')}
                    <div class="ap-character-position" hidden>
                        <div class="ap-coordinate-fields">
                            <label class="ap-field">가로 위치 (0–1)<input class="ap-input char-center-input" type="number" min="0" max="1" step="0.01" data-index="${index}" data-axis="x" value="${Number.isFinite(item.center?.x) ? item.center.x : ''}" placeholder="자동"></label>
                            <label class="ap-field">세로 위치 (0–1)<input class="ap-input char-center-input" type="number" min="0" max="1" step="0.01" data-index="${index}" data-axis="y" value="${Number.isFinite(item.center?.y) ? item.center.y : ''}" placeholder="자동"></label>
                        </div>
                    </div>
                </div>
            </div>
        `;
        const cell = $(html);
        cell.find('.char-folder-select').val(folders.some(folder => folder.id === item.folder) ? item.folder : '');
        return { folder: item.folder, cell };
    });
    for (const { folder, items } of groupByFolder(cells, folders)) {
        const target = folder ? folderBox({ folder, count: items.length, folders: characterFolders }) : null;
        if (target) {
            $list.append(target.box);
            if (!items.length) target.body.append(emptyFolder(folder, characterFolders, '캐릭터 고르기'));
        } else if (folders.length && items.length) $list.append(el('div', 'ap-mini-title', '폴더 없음'));
        $(target?.body ?? $list).append(items.map(item => item.cell));
    }

    syncCharacterPositionVisibility(getNaiParams());

    $('.char-folder-select').on('change', function () {
        moveToFolder(charData[Number(this.dataset.index)], this.value);
        persist();
        renderCharacterPrompts({ force: true });
    });

    $('.char-name-input').off('input').on('input', function() {
        const idx = $(this).data('index');
        charData[idx].name = $(this).val();
        persist();
    });

    $('.char-center-input').off('change').on('change', function() {
        const item = charData[Number(this.dataset.index)];
        item.center ??= {};
        if (this.value === '') delete item.center[this.dataset.axis];
        else item.center[this.dataset.axis] = Number(this.value);
        persist();
    });

    $('.char-prompt-input').off('input').on('input', function() {
        const idx = $(this).data('index');
        charData[idx].prompt = $(this).val();
        persist();
    });

    $('.char-clothing-input').off('input').on('input', function() {
        const idx = $(this).data('index');
        charData[idx].clothing = $(this).val();
        persist();
    });

    $('.char-uc-input').off('input').on('input', function() {
        const idx = $(this).data('index');
        charData[idx].uc = $(this).val();
        persist();
    });

    $('.char-enabled-checkbox').off('change').on('change', function() {
        const idx = $(this).data('index');
        charData[idx].enabled = $(this).prop('checked');
        syncCharacterPositionVisibility(getNaiParams());
        persist();
    });

    $('.remove-char-prompt-btn').off('click').on('click', async function() {
        const item = charData[$(this).data('index')];
        const filled = ['name', 'prompt', 'clothing', 'uc'].some(key => String(item?.[key] || '').trim());
        if (filled && !await showPopup(popupText(`‘${item.name || '이름 없음'}’의 외형 정보를 삭제할까요?`), POPUP_TYPE.CONFIRM, '', { okButton: '삭제', cancelButton: '취소' })) return;
        const idx = charData.indexOf(item);
        if (idx < 0) return;
        charData.splice(idx, 1);
        persist();
        renderCharacterPrompts({ force: true });
    });
}

$(document).off('click', '#add_char_prompt_btn').on('click', '#add_char_prompt_btn', function() {
    const owner = getCharacterPromptOwner();
    if (!owner) return;
    const entries = (extension_settings[extensionName].characterPrompts ??= {})[owner.avatar] ??= [];
    entries.push({ name: '', prompt: '', clothing: '', enabled: true });
    persist();
    renderCharacterPrompts({ force: true });
});

function onSaveCharLink() {
    const context = getContext();
    const charId = context.characterId;
    if (!characters[charId]) return;

    const presetName = $('#prompt_preset_select').val();
    if (!presetName) {
        toastr.warning("먼저 템플릿을 선택하거나 작성해 주세요.");
        return;
    }

    const avatarFile = characters[charId].avatar;
    const settings = extension_settings[extensionName], before = commonBeforePick;
    settings.linkedPresets[avatarFile] = presetName;
    // 연결하려고 고른 템플릿이 다른 봇의 지시문까지 바꾸지 않게 한다.
    if (before) {
        settings.promptInjection.prompt = before.prompt;
        settings.activePromptPreset = before.preset;
    }
    commonBeforePick = null;
    persist();
    renderCharacterLinkUI();
    renderAllLinkedPresetsList(); 
    toastr.success('이 캐릭터에 템플릿을 연결했습니다. 다른 캐릭터의 지시문은 그대로입니다.');
}

function onRemoveCharLink() {
    const context = getContext();
    const charId = context.characterId;
    if (!characters[charId]) return;

    const avatarFile = characters[charId].avatar;
    
    if (extension_settings[extensionName].linkedPresets[avatarFile]) {
        delete extension_settings[extensionName].linkedPresets[avatarFile];
        persist();
        renderCharacterLinkUI();
        renderAllLinkedPresetsList(); 
        toastr.info('연결을 해제했습니다. 이제 공통 지시문을 씁니다.');
    }
}

function renderAllLinkedPresetsList() {
    const $container = $('#gen-linked-char-list-container');
    $container.empty();

    const linked = extension_settings[extensionName].linkedPresets;
    if (!linked || Object.keys(linked).length === 0) {
        $container.append('<p class="ap-empty">연결된 캐릭터가 없습니다.</p>');
        return;
    }

    const avatarToName = {};
    characters.forEach(c => avatarToName[c.avatar] = c.name);

	Object.keys(linked).forEach(avatarFile => {
        const presetName = linked[avatarFile];
        const charName = avatarToName[avatarFile] || `(알 수 없음: ${avatarFile})`;
        
        const $item = $(`
            <div class="gen-linked-item">
                <span><strong>${escapeHtmlAttribute(charName)}</strong><small>${escapeHtmlAttribute(presetName)}</small></span>
                <button type="button" class="ap-button gen-delete-link-btn">해제</button>
            </div>
        `);

        $item.find('.gen-delete-link-btn').on('click', function() {
            delete extension_settings[extensionName].linkedPresets[avatarFile];
            persist();
            renderAllLinkedPresetsList();
            renderCharacterLinkUI();
        });

        $container.append($item);
    });
}
/** ST에서 캐릭터 이름을 바꾸면 파일 이름도 바뀐다. 그 이름으로 저장한 것을 새 이름으로 옮긴다. */
eventSource.on(event_types.CHARACTER_RENAMED, (oldAvatar, newAvatar) => {
    const settings = extension_settings[extensionName];
    if (!settings || !newAvatar || oldAvatar === newAvatar) return;
    let moved = false;
    for (const field of ['characterPrompts', 'characterFolders', 'linkedPresets']) {
        const table = settings[field];
        if (!table || !Object.hasOwn(table, oldAvatar)) continue;
        const value = table[oldAvatar], left = table[newAvatar];
        delete table[oldAvatar];
        moved = true;
        // 새 이름으로 예전에 저장해 둔 것이 남아 있으면 덮어쓰지 않는다. 겹친 외형은 꺼 둔 채로 뒤에 붙인다.
        if (!Array.isArray(value) || !left?.length) table[newAvatar] = value;
        else if (value.length) table[newAvatar] = [...value, ...(field === 'characterPrompts' ? left.map(item => ({ ...item, enabled: false })) : left)];
    }
    if (moved) persist();
});

function renderStorageManagementList() {
    const $container = $('#gen-storage-mgmt-list-container');
    $container.empty();

    const charPrompts = extension_settings[extensionName].characterPrompts || {};
    const linkedPresets = extension_settings[extensionName].linkedPresets || {};

    const allSavedAvatars = new Set([...Object.keys(charPrompts).filter(key => charPrompts[key]?.length), ...Object.keys(linkedPresets).filter(key => linkedPresets[key] != null)]);

    if (allSavedAvatars.size === 0) {
        $container.append('<p class="ap-empty">저장된 데이터가 없습니다.</p>');
        return;
    }

    const avatarToName = {};
    characters.forEach(c => avatarToName[c.avatar] = c.name);
    for (const [avatar, name] of Object.entries(power_user.personas || {})) avatarToName[PERSONA_KEY + avatar] = `${name} (내 페르소나)`;

	allSavedAvatars.forEach(avatarFile => {
        const charName = avatarToName[avatarFile];
        const displayName = charName || (avatarFile.startsWith(PERSONA_KEY) ? `(지운 페르소나) ${avatarFile.slice(PERSONA_KEY.length)}` : `(지운 캐릭터) ${avatarFile}`);
        
        const hasPrompt = charPrompts[avatarFile] && charPrompts[avatarFile].length > 0;
        const hasLink = linkedPresets[avatarFile] !== undefined && linkedPresets[avatarFile] !== null;

        if (!hasPrompt && !hasLink) {
            return;
        }

        const $item = $(`
            <div class="gen-linked-item">
                <span><strong>${escapeHtmlAttribute(displayName)}</strong><small>${[hasPrompt && '외형', hasLink && '전용 지시문'].filter(Boolean).join(', ')}</small></span>
                <button type="button" class="ap-button ap-danger gen-delete-storage-btn">삭제</button>
            </div>
        `);

        $item.find('.gen-delete-storage-btn').on('click', async function() {
            const avatar = avatarFile;
            const confirm = await showPopup(
                popupText(`‘${displayName}’의 외형 정보와 지시문 연결을 모두 삭제할까요?`),
                POPUP_TYPE.CONFIRM, '', { okButton: '삭제', cancelButton: '취소' },
            );
            if (confirm) {
                delete extension_settings[extensionName].characterPrompts[avatar];
                delete extension_settings[extensionName].linkedPresets[avatar];
                delete extension_settings[extensionName].characterFolders?.[avatar];
                persist();
                renderStorageManagementList();
                renderCharacterLinkUI(); 
                renderCharacterPrompts(); 
                toastr.success('저장된 데이터를 삭제했습니다.');
            }
        });

        $container.append($item);
    });
}
function updatePresetSelect(forceSelectedName = null) {
    const select = $('#prompt_preset_select');
    if (!select.length) return;

    const currentPrompt = extension_settings[extensionName].promptInjection.prompt;
    const presets = extension_settings[extensionName].promptPresets || {};
    
    const currentlySelected = select.val();
    
    select.empty();
    select.append('<option value="">직접 입력한 내용</option>');

    let matchedKey = null;
    Object.keys(presets).sort().forEach(key => {
        const option = $('<option></option>').val(key).text(key);
        select.append(option);

        if (presets[key] === currentPrompt) matchedKey = key;
    });

    // 내용이 같은 템플릿이 여러 개일 수 있으므로, 마지막으로 고른 이름을 먼저 믿는다.
    const remembered = extension_settings[extensionName].activePromptPreset;
    const candidates = [
        presets[forceSelectedName] !== undefined && forceSelectedName,
        presets[remembered] !== undefined && presets[remembered] === currentPrompt && remembered,
        matchedKey,
        presets[remembered] !== undefined && remembered,
        presets[currentlySelected] !== undefined && currentlySelected,
    ];
    select.val(candidates.find(Boolean) || '');
    renderPromptStatus();
}

/** 고를 수 있는 연결 프로필 [id, 이름]. 첫 칸은 지금 ST 연결을 그대로 쓰는 것이다. */
function connectionProfiles() {
    const profiles = getContext()?.extensionSettings?.connectionManager?.profiles;
    return [['', '현재 사용 중인 연결 · ST 설정 사용'], ...(Array.isArray(profiles) ? profiles : []).filter(profile => profile?.id)
        .map(profile => [profile.id, String(profile.name || profile.id)]).sort((a, b) => a[1].localeCompare(b[1]))];
}

/** 지운 프로필이 저장돼 있으면 화면에 보이는 대로 현재 연결을 쓴다. */
function liveProfileId(id) {
    return id && connectionProfiles().some(([value]) => value === id) ? id : '';
}

function renderProfileSelect(selector, current = '') {
    const select = $(selector)[0];
    if (!select) return;
    select.replaceChildren(...connectionProfiles().map(([id, name]) => new Option(name, id)));
    select.value = liveProfileId(current);
}

// AI가 대화 속 사용자를 이 이름으로 불러 쓰도록 알려 준다.
function buildAvailableCharacterRefsPrompt() {
    const refs = getCurrentAutopicCharacterPromptsForNai().filter(item => item.name);

    if (refs.length === 0) {
        return '';
    }

    const lines = refs.map(item => {
        return `- ${item.name}${item.clothing ? ` | <apchar_outfit>${item.clothing}</apchar_outfit>` : ''}`;
    });

    return `\n\n<autopic_registered_characters>\nThese are the only valid ref names for <apchar ref=\"...\">. Use a ref only when the exact name is listed before the '|' symbol.\n${lines.join('\n')}\n</autopic_registered_characters>`;
}

function getFinalPrompt() {
    const context = getContext();
    const charId = context.characterId ?? (characters.findIndex(c => c.avatar === context.character?.avatar));
    let finalPrompt = extension_settings[extensionName].promptInjection.prompt;

    if (charId !== undefined && charId !== -1 && characters[charId]) {
        const avatarFile = characters[charId].avatar;
        const linkedPresetName = extension_settings[extensionName].linkedPresets[avatarFile];

        if (linkedPresetName && extension_settings[extensionName].promptPresets[linkedPresetName]) {
            finalPrompt = extension_settings[extensionName].promptPresets[linkedPresetName];
        }

        const charData = extension_settings[extensionName].characterPrompts[avatarFile] || [];

        const charCount = Math.max(charData.length, 1);
        for (let i = 1; i <= charCount; i++) {
            const placeholder = `{autopic_char${i}}`;
            const item = charData[i - 1];
            let replacement = "";

            if (item && item.enabled !== false && item.prompt && item.prompt.trim()) {
                replacement = item.prompt;
            }

            finalPrompt = finalPrompt.split(placeholder).join(replacement);
        }
        // 등록한 캐릭터보다 큰 번호의 자리는 비운다.
        finalPrompt = finalPrompt.replace(/\{autopic_char\d+\}/g, '');
    } else {
        for (let i = 1; i <= 20; i++) {
            finalPrompt = finalPrompt.split(`{autopic_char${i}}`).join("");
        }
    }

    const persona = getCurrentAutopicCharacterPromptsForNai().find(item => item.name === getContext().name1)?.prompt ?? '';
    return finalPrompt.split('{autopic_user}').join(persona) + buildAvailableCharacterRefsPrompt() + getOutfitPrompt();
}

eventSource.on(
    event_types.CHAT_COMPLETION_PROMPT_READY,
    async function (eventData) {
        try {
            // Raw manual requests already carry their own template and selected context.
            if (eventData.chat?.some(item => typeof item.content === 'string' && (item.content.includes('<autopic_manual_task>') || item.content.includes(CHARACTER_TASK_TAG)))) return;
            if (!extension_settings[extensionName]?.promptInjection?.enabled || 
                extension_settings[extensionName].insertType === INSERT_TYPE.DISABLED) {
                return;
            }

            const prompt = getFinalPrompt(); 
            const depth = extension_settings[extensionName].promptInjection.depth || 0;
            const role = extension_settings[extensionName].promptInjection.position.replace('deep_', '') || 'system';

            if (depth === 0) {
                // depth=0이면 system 프롬프트를 맨 앞(index 0)에 삽입
                eventData.chat.unshift({ role: role, content: prompt });
            } else {
                eventData.chat.splice(-depth, 0, { role: role, content: prompt });
            }
        } catch (error) {
            console.error(`[${extensionName}] Prompt injection error:`, error);
        }
    },
);

/** -------------------------------------------------------
 * 초기화 및 메시지 감시 로직
 * ------------------------------------------------------- */

/** 그림을 메시지에 넣은 뒤 리롤용 제목과 버튼을 맞춘다. */
function finishImageMessage(mesId) {
    const context = getContext();
    const message = context.chat[mesId];
    if (message && !message.is_user && !message.extra?.title) {
        const picRegex = /<pic[^>]*\sprompt="([^"]*)"[^>]*?>/i;
        const picMatch = message.mes.match(picRegex);
        if (picMatch && picMatch[1]) {
            if (!message.extra) message.extra = {};
            message.extra.title = picMatch[1];
        } else {
            // img 태그의 title은 내부에 따옴표가 포함될 수 있으므로 DOM 파싱 사용
            const imgTagMatch = message.mes.match(/<img[^>]+>/i);
            if (imgTagMatch) {
                const tempDiv = document.createElement('div');
                tempDiv.innerHTML = imgTagMatch[0];
                const imgEl = tempDiv.querySelector('img');
                const titleVal = getAutopicImagePrompt(message, imgEl);
                if (titleVal) {
                    if (!message.extra) message.extra = {};
                    message.extra.title = titleVal;
                }
            }
        }
    }
    refreshAutopicMessageControls(mesId);
}

function selectSettingsTab(id) {
    $('#autopic_settings_container .ap-tab').each(function () {
        const active = this.dataset.tab === id;
        this.classList.toggle('active', active);
        this.setAttribute('aria-selected', String(active));
        this.tabIndex = active ? 0 : -1;
    });
    $('#autopic_settings_container .ap-tab-panel').each(function () { this.classList.toggle('active', this.id === id); });
    if (id === 'tab-gen-templates') renderCharacterLinkUI();
    if (id === 'tab-gen-character') renderCharacterPrompts();
    // 펼쳐 둔 목록은 다른 탭에서 바꾼 내용을 다시 읽는다.
    if ($('#gen-storage-details').prop('open')) renderStorageManagementList();
    if ($('#gen-linked-details').prop('open')) renderAllLinkedPresetsList();
}

function openAutopicSettings(tab = 'tab-gen-style') {
    if ($('#rm_extensions_block').hasClass('closedDrawer')) $('#extensions-settings-button .drawer-toggle').trigger('click');
    selectSettingsTab(tab);
    setTimeout(() => {
        const container = $('#autopic_settings_container');
        if (!container.length) return;
        // 설정 묶음 자체는 display: contents라 스크롤할 수 없어 제목 줄을 쓴다.
        const header = container.find('.inline-drawer-header').first();
        const content = container.find('.inline-drawer-content').first();
        if (content.is(':hidden')) header.trigger('click');
        // 펼침이 끝나 높이가 생긴 뒤에야 끝까지 스크롤된다.
        content.promise().done(() => header[0]?.scrollIntoView({ block: 'start' }));
    }, 400);
}

$(function () {
    (async function () {

        const settingsHtml = await $.get(`${extensionFolderPath}/settings.html`);

        await loadSettings();
        await addToWandMenu();
        await createSettings(settingsHtml);
        initializeSlotSettings();
        quickPanel.mount();
        watchSelects();
        // ST 이미지 생성 확장에서 스타일을 바꿔도 표시를 맞춘다.
        $(document).on('change', '#sd_style, #sd_prompt_prefix, #sd_negative_prompt', scheduleUiSync);
        scheduleBuiltInPromptPresetUpdateOffer();

        $('#extensions-settings-button').on('click', () => setTimeout(updateUI, 200));

        eventSource.on(event_types.MESSAGE_UPDATED, (mesId) => {
            cleanMessageImageRecords(getContext().chat?.[mesId]);
            const context = getContext();
            const message = context.chat[mesId];
            if (message && !message.is_user && !message.extra?.title) {
                const picRegex = /<pic[^>]*\sprompt="([^"]*)"[^>]*?>/i;
                const imgRegex = /<img[^>]*\stitle="([^"]*)"[^>]*?>/i;
                const match = message.mes.match(picRegex) || message.mes.match(imgRegex);
                if (match && match[1]) {
                    if (!message.extra) message.extra = {};
                    message.extra.title = match[1];
                }
            }
            refreshAutopicMessageControls(mesId);
        });

        if (event_types.MESSAGE_EDITED) eventSource.on(event_types.MESSAGE_EDITED, mesId => {
            const message = getContext().chat?.[mesId];
            if (message) { compactAutopicImageTitles(message); cleanMessageImageRecords(message); }
        });

        eventSource.on(event_types.CHARACTER_MESSAGE_RENDERED, (mesId) => {
            refreshAutopicMessageControls(mesId);
        });

        eventSource.on(event_types.MESSAGE_SWIPED, (eventData) => {
            const mesId = typeof eventData === 'object'
                ? eventData?.messageId ?? eventData?.mesId ?? eventData?.id
                : eventData;
            refreshAutopicMessageControls(mesId, [80, 250, 600, 1000]);
        });

        eventSource.on(event_types.MESSAGE_SWIPE_DELETED, (eventData) => {
            refreshAutopicMessageControls(eventData?.messageId, [120, 400]);
        });

        if (event_types.PERSONA_CHANGED) eventSource.on(event_types.PERSONA_CHANGED, () => renderCharacterPrompts({ force: true }));
        // ‘이전 메시지 더 보기’로 나온 메시지는 따로 렌더링 알림이 오지 않는다.
        if (event_types.MORE_MESSAGES_LOADED) eventSource.on(event_types.MORE_MESSAGES_LOADED, initializeAllAutopicMessageControls);
        eventSource.on(event_types.CHAT_CHANGED, () => {
            commonBeforePick = null;
            renderCharacterLinkUI();
            renderCharacterPrompts();
            initializeAllAutopicMessageControls();
		});

        /* -------------------------------------------------------
         * 모바일 전용: 돋보기 차단 및 UI 토글 로직 (Capture phase)
         * ------------------------------------------------------- */
        document.addEventListener('click', function (e) {
            const target = e.target;
            const $mediaContainer = $(target).closest('.autopic-media-owner .mes_media_container, .autopic-tag-img-wrapper');
            
            if ($mediaContainer.length === 0) {
                $('.mes_media_container.ui-active, .autopic-tag-img-wrapper.ui-active').removeClass('ui-active');
                return;
            }

            const isButton = $(target).closest('.right_menu_button, .mes_img_controls, .mes_img_swipes, .autopic-control-btn, .autopic-tag-controls, .autopic-aux-controls, .reroll-trigger').length > 0;

            if (window.innerWidth < 1000 && !$mediaContainer.hasClass('ui-active')) {
                if (!isButton) {
                    e.stopImmediatePropagation();
                    e.preventDefault();
                    $('.mes_media_container.ui-active, .autopic-tag-img-wrapper.ui-active').removeClass('ui-active');
                    $mediaContainer.addClass('ui-active');
                }
                return;
            }

            // PC는 바로, 휴대폰은 버튼을 띄운 뒤 한 번 더 누르면 크게 본다.
            if (!isButton && target.matches('img')) {
                e.stopImmediatePropagation();
                e.preventDefault();
                openChatImage(target);
                return;
            }

            if (window.innerWidth < 1000 && $mediaContainer.hasClass('ui-active') && !isButton) {
                e.stopImmediatePropagation();
                e.preventDefault();
                $mediaContainer.removeClass('ui-active');
            }
            
        }, true);

        $(document).off('click.autopicReroll', '.autopic-image-reroll-button').on('click.autopicReroll', '.autopic-image-reroll-button', function (e) {
            if ($(this).hasClass('mes_img_swipe_counter')) {
                e.stopPropagation();
                e.preventDefault();
                if (openCurrentTextSwipeRerollIfAvailable($(this).closest('.mes').attr('mesid'))) return;
            }

            const messageBlock = $(this).closest('.mes');
            const mesId = messageBlock.attr('mesid');
            
            let $visibleImg = messageBlock.find('.mes_img_container:not([style*="display: none"]) img.mes_img');
            
            if ($visibleImg.length === 0) $visibleImg = messageBlock.find('img.mes_img').first();
            
            const imgTitle = $visibleImg.attr('title') || $visibleImg.attr('alt') || "";
            const currentSwipeIdx = getCurrentSwipeIndexFromMessageBlock(messageBlock);
            
            handleReroll(mesId, imgTitle, null, $visibleImg.attr('src') || '', currentSwipeIdx);
        });

        $(document).off('click', '.autopic-image-seed-save-button').on('click', '.autopic-image-seed-save-button', async function(e) {
            e.preventDefault();
            e.stopImmediatePropagation();

            const messageBlock = $(this).closest('.mes');
            let $visibleImg = messageBlock.find('.mes_img_container:not([style*="display: none"]) img.mes_img');
            if ($visibleImg.length === 0) $visibleImg = messageBlock.find('img.mes_img').first();

            await saveSeedFromImageSrc($(this).closest('.mes_media_container').find('img.mes_img').attr('src') || selectedGallerySource(getContext().chat?.[Number(messageBlock.attr('mesid'))]) || $visibleImg.attr('src') || '');
        });

        $(document).off('click.autopicSeedRefresh', '.mes_img_swipe_left, .mes_img_swipe_right')
            .on('click.autopicSeedRefresh', '.mes_img_swipe_left, .mes_img_swipe_right', function() {
                const mesId = $(this).closest('.mes').attr('mesid');
                scheduleInlineGalleryControlRefresh(mesId);
            });

        $(document).off('click.autopicTag', '.reroll-trigger').on('click.autopicTag', '.reroll-trigger', function(e) {
            e.preventDefault(); 
            e.stopImmediatePropagation();
            const mesId = $(this).data('mesid');
            const prompt = $(this).data('prompt');
            const autopicId = $(this).attr('data-autopic-id');
            const imageSrc = $(this).attr('data-image-src') || '';
            handleReroll(mesId, prompt, autopicId, imageSrc);
        });
        $(document).off('click', '.autopic-save-seed-trigger').on('click', '.autopic-save-seed-trigger', async function(e) {
            e.preventDefault();
            e.stopImmediatePropagation();
            await saveSeedFromImageSrc($(this).attr('data-image-src') || '');
        });
        $(document).on('click', '.swipe_left, .swipe_right', function () {
            const $message = $(this).closest('.mes');
            const mesId = $message.attr('mesid');
            
            if (mesId !== undefined) {
                // ST 스와이프 렌더링이 끝날 때까지 충분히 기다린 후 버튼 재부착
                refreshAutopicMessageControls(mesId);
            }
        });

    })();
});
// 끈 버튼은 숨기지 않고 메뉴에서 뺀다. 이 메뉴를 읽어 가는 다른 확장에도 보이지 않게 하기 위해서다.
const wandAnchor = document.createComment('AutoPic');
let wandButtons = [];
function wandHidden() {
    const hidden = extension_settings[extensionName].wandHidden;
    return Array.isArray(hidden) ? hidden : [];
}
function placeWandButtons() {
    for (const node of wandButtons) node.remove();
    if (wandAnchor.isConnected) wandAnchor.before(...wandButtons.filter(node => !wandHidden().includes(node.id)));
    updateToggleButtonStyle();
}

async function addToWandMenu() {
    try {
        if (wandButtons.length) return;
        const buttonHtml = await $.get(`${extensionFolderPath}/button.html`);
        const extensionsMenu = $("#extensionsMenu");
        if (!extensionsMenu.length) { setTimeout(addToWandMenu, 1000); return; }
        extensionsMenu.append(buttonHtml);
        $('#autopic_menu_item').on('click', () => quickPanel.open());
        $('#autopic_manual_wand_button').on('click', drawLastReply);
        $('#st_image_reroll_wand_button').on('click', () => handleLastImageReroll());
        $('#st_image_toggle_active_button').on('click', () => {
            setGenerationEnabled(extension_settings[extensionName].insertType === INSERT_TYPE.DISABLED);
            toastr.info(extension_settings[extensionName].insertType === INSERT_TYPE.DISABLED ? '자동 생성을 껐습니다.' : '자동 생성을 켰습니다.', '오토픽');
        });
        wandButtons = $('#autopic_menu_item, #autopic_manual_wand_button, #st_image_reroll_wand_button, #st_image_toggle_active_button').get();
        extensionsMenu.append(wandAnchor);
        placeWandButtons();
    } catch (e) { console.warn('[Image Auto Gen] Wand button failed:', e); }
}

function updateToggleButtonStyle() {
    const isActive = extension_settings[extensionName].insertType !== INSERT_TYPE.DISABLED;
    $('#st_image_toggle_text').text(isActive ? '오토픽 자동 생성 끄기' : '오토픽 자동 생성 켜기');
}

/** 글 속 마지막 오토픽 그림. 카드 장식 그림은 빼고, 이름표 없이 저장하던 예전 그림은 포함한다. */
function lastInlineAutopicImage(text) {
    const template = document.createElement('template');
    template.innerHTML = String(text ?? '');
    return [...template.content.querySelectorAll('img[data-autopic-id], img[title][src*="user/images/"]')].at(-1);
}

async function handleLastImageReroll() {
    const context = getContext();
    const chat = context.chat;
    
    const picRegex = /<pic[^>]*\sprompt="([^"]*)"[^>]*?>/g;
    const autopicRegex = /<autopic\b[^>]*>[\s\S]*?<\/autopic>/i;

    for (let i = chat.length - 1; i >= 0; i--) {
        const message = chat[i];
        if (message.is_user) continue;

        const lastSlotId = slotIds(message.mes).at(-1);
        if (lastSlotId) {
            await rerollImageSlot(i, lastSlotId);
            return;
        }

        const hasPic = message.mes.match(picRegex);
        recoverGalleryRecords(message);
        migrateImageRecords(message);
        const inlineImage = lastInlineAutopicImage(message.mes);
        const hasImg = !!inlineImage;
        const hasAutopic = getStructuredRequestsFromText(message.mes).length > 0 || autopicRegex.test(message.mes);
        const hasExtra = message.extra && (message.extra.image || message.extra.image_swipes || (message.extra.autopic_images && gallerySources(message).length > 0));
        const textSwipeId = getCurrentTextSwipeId(message);
        const textSwipePayloads = getAutopicTextSwipePayloads(message, textSwipeId);

        if (textSwipePayloads.length > 0) {
            handleReroll(i, '', null, null, null, textSwipeId);
            return;
        }

        if (hasAutopic && !hasImg && !hasExtra) {
            handleReroll(i, '');
            return;
        }

        if (hasPic || hasImg || hasExtra) {
            const $message = $(`.mes[mesid="${i}"]`);
            let $visibleImg = $message.find('.mes_img_container:not([style*="display: none"]) img.mes_img');
            if ($visibleImg.length === 0) $visibleImg = $message.find('img.mes_img').first();
            if ($visibleImg.length === 0 && inlineImage) {
                handleReroll(i, getAutopicImagePrompt(message, inlineImage), inlineImage.getAttribute('data-autopic-id'), inlineImage.getAttribute('src'));
                return;
            }

            let prompt = $visibleImg.attr('title') || $visibleImg.attr('alt') || message.extra?.title || "";
            const imageSrc = $visibleImg.attr('src') || '';
            const currentSwipeIdx = getCurrentSwipeIndexFromMessageBlock($message);
            if (!prompt && hasImg) {
                const match = message.mes.match(/title="([^"]*)"/);
                if (match) prompt = match[1];
            }
            handleReroll(i, prompt, null, imageSrc, currentSwipeIdx);
            return;
        }
    }
    toastr.info("생성 가능한 이미지를 찾을 수 없습니다.");
}

function normalizeImageSwipeSrc(src) {
    const value = decodeHtmlAttribute(String(src ?? '')).trim();
    return value.replace(/^data:image\/[^;,]+;base64,/i, '');
}

async function getImageArrayBufferFromSrc(src) {
    const imageSrc = decodeHtmlAttribute(String(src ?? '')).trim();
    if (!imageSrc) throw new Error('Image source is empty.');

    const dataUrlMatch = imageSrc.match(/^data:image\/[^;,]+;base64,(.+)$/i);
    if (dataUrlMatch) {
        const binary = atob(dataUrlMatch[1]);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
        return bytes.buffer;
    }

    const response = await fetch(imageSrc, { headers: getRequestHeaders() });
    if (!response.ok) {
        throw new Error(`Image fetch failed: ${response.status}`);
    }

    return await response.arrayBuffer();
}

function syncNaiSeedUi() {
    const nai = getNaiParams();
    $('#nai_seed_enabled').prop('checked', !!nai.seedEnabled);
    $('#nai_seed_value').val(nai.seed ?? '');
}

async function saveSeedFromImageSrc(src) {
    const nai = getNaiParams();
    if (!nai.useServerPlugin && !isDirect(nai)) {
        toastr.warning('생성값 탭에서 서버 플러그인 기능을 먼저 켜 주세요.', '오토픽');
        return;
    }

    try {
        const arrayBuffer = await getImageArrayBufferFromSrc(src);
        const metadata = await readMetadataBuffer(arrayBuffer);
        const seed = metadata.data.seed;

        if (!Number.isInteger(Number(seed)) || seed == null || Number(seed) < 0 || Number(seed) > 4294967295) {
            toastr.warning('현재 이미지에서 Seed 메타데이터를 찾지 못했습니다.', 'AutoPic Seed');
            return;
        }

        nai.seed = seed;
        nai.seedEnabled = true;
        syncNaiSeedUi();
        persist();
        toastr.success(`Seed ${seed} 등록 완료`, 'AutoPic Seed');
    } catch (error) {
        console.warn('[AutoPic Seed] Failed to save seed from image:', error);
        toastr.error('현재 이미지의 Seed를 읽지 못했습니다.', 'AutoPic Seed');
    }
}

function getCurrentSwipeIndexFromMessageBlock($message) {
    const counterText = $message.find('.mes_img_swipe_counter').first().text().trim();
    const match = counterText.match(/^(\d+)\s*\/\s*(\d+)$/);
    if (!match) return -1;

    const current = Number(match[1]);
    const total = Number(match[2]);
    if (!Number.isInteger(current) || !Number.isInteger(total) || current < 1 || current > total) {
        return -1;
    }

    return current - 1;
}

function getCurrentTextSwipeId(message) {
    const swipeId = Number(message?.swipe_id ?? 0);
    const swipes = Array.isArray(message?.swipes) ? message.swipes : [];

    if (Number.isInteger(swipeId) && swipeId >= 0 && (!swipes.length || swipeId < swipes.length)) {
        return swipeId;
    }

    return 0;
}

function getTextSwipeContent(message, swipeId = getCurrentTextSwipeId(message)) {
    const swipes = Array.isArray(message?.swipes) ? message.swipes : [];
    return String(swipes[swipeId] ?? message?.mes ?? '');
}

function hashAutopicTextSwipeContent(text) {
    const normalized = stripAutopicRuntimeMarkup(text).trim();
    let hash = 2166136261;

    for (let i = 0; i < normalized.length; i++) {
        hash ^= normalized.charCodeAt(i);
        hash = Math.imul(hash, 16777619);
    }

    return (hash >>> 0).toString(36);
}

function getAutopicTextSwipeHash(message, swipeId = getCurrentTextSwipeId(message)) {
    return hashAutopicTextSwipeContent(getTextSwipeContent(message, swipeId));
}

function getAutopicTextSwipePayloads(message, swipeId = getCurrentTextSwipeId(message)) {
    const byHash = message?.extra?.autopic_text_swipe_payloads_by_hash;
    const hash = getAutopicTextSwipeHash(message, swipeId);
    const hashedPayloads = byHash?.[hash];
    if (Array.isArray(hashedPayloads)) return hashedPayloads.map(p => resolveRecord(message, p)).filter(Boolean);
    if (byHash && typeof byHash === 'object' && Object.keys(byHash).length > 0) return [];

    const bySwipe = message?.extra?.autopic_text_swipe_payloads;
    const payloads = bySwipe?.[String(swipeId)];
    return Array.isArray(payloads) ? payloads.map(p => resolveRecord(message, p)).filter(Boolean) : [];
}

function openCurrentTextSwipeRerollIfAvailable(mesId) {
    if (extension_settings[extensionName].insertType !== INSERT_TYPE.INLINE) return false;

    const context = getContext();
    const message = context.chat?.[Number(mesId)];
    if (!message) return false;

    const textSwipeId = getCurrentTextSwipeId(message);
    if (getAutopicTextSwipePayloads(message, textSwipeId).length === 0) return false;

    handleReroll(mesId, '', null, null, null, textSwipeId);
    return true;
}

const pendingControlFrames = new Map();
function useImageSlots() {
    const settings = extension_settings[extensionName];
    return settings?.translationCompatibility === 'slots' && currentInsertType(settings) === INSERT_TYPE.REPLACE;
}

/** 자동 생성이 꺼져 있을 때 알림을 눌러 그리면 마지막에 쓰던 자리에 넣는다. */
function currentInsertType(settings) {
    return settings.insertType === INSERT_TYPE.DISABLED ? settings.lastNonDisabledType || INSERT_TYPE.INLINE : settings.insertType;
}

const TRANSLATION_FIELDS = ['display_text', 'original_translation_backup', 'original_text_for_translation'];
/** 원문에서 그림 자리만 바뀐 것을 번역문에도 옮긴다. */
function syncTranslation(message, oldText, change) {
    for (const field of TRANSLATION_FIELDS) {
        const text = message.extra?.[field];
        if (typeof text === 'string') message.extra[field] = text === oldText ? message.mes : change(text);
    }
}

/** 그림이 바뀐 것을 다른 확장에 알린다. 번역기는 글이 수정된 줄 알고 번역문을 지우기도 하므로 되돌려 놓는다. */
async function announceImageChange(index, message, keepTranslation = true) {
    const { chat } = getContext(), text = message.mes, saved = {};
    for (const field of TRANSLATION_FIELDS) if (typeof message.extra?.[field] === 'string') saved[field] = message.extra[field];
    await eventSource.emit(event_types.MESSAGE_UPDATED, index);
    if (!keepTranslation || !saved.display_text || message.extra?.display_text) return;
    if (getContext().chat !== chat || chat[index] !== message || message.mes !== text) return;
    message.extra = Object.assign(message.extra || {}, saved);
    updateMessageBlock(index, message);
    renderMessageSlots(index);
    await getContext().saveChat();
}

function renderMessageSlots(mesId, eagerSlotId = null) {
    const id = Number(mesId);
    if (!Number.isInteger(id)) return;
    const message = getContext().chat?.[id];
    // Also retain this minimal normal-render fallback when compatibility is off.
    if (!message?.mes?.includes('autopic-image-slot')) return;
    const result = renderSlots(document.querySelector(`.mes[mesid="${id}"] .mes_text`), message, { eagerSlotId });
    attachTagControls(id);
    return result;
}

const subscribeSlotTranslation = slotSubscription(eventSource, renderMessageSlots);
function syncSlotCompatibility() {
    const settings = extension_settings[extensionName];
    const enabled = settings.translationCompatibility === 'slots';
    subscribeSlotTranslation(enabled);
    if (configureSlotProtection(extension_settings['llm-translator-custom'], settings, enabled)) persist();
    $('#autopic_translation_compatibility').val(enabled ? 'slots' : 'off');
    $('#autopic_translation_details').prop('hidden', !enabled);
    $('#autopic_translation_detected').text(extension_settings['llm-translator-custom'] ? 'llm-translator-custom 감지됨 · ‘글 사이’ 방식에서 사용할 수 있습니다.' : '번역 확장을 사용하는 경우 켜세요.');
}

function initializeSlotSettings() {
    syncSlotCompatibility();
    $('#autopic_translation_compatibility').on('change', function () {
        extension_settings[extensionName].translationCompatibility = this.value === 'slots' ? 'slots' : 'off';
        syncSlotCompatibility();
        persist();
    });
    $('#autopic_convert_slots').on('click', convertCurrentChatSlots);
    // Extensions can initialize after AutoPic. This does not enable the option.
    if (event_types.APP_READY) eventSource.on(event_types.APP_READY, syncSlotCompatibility);
}

async function generateImageSlot(context, message, slot, prepared, styleId = '') {
    const src = await sdCallWithRescale({ quiet: 'true' }, prepared.prompt || '', prepared.naiPayload, styleId);
    if (typeof src !== 'string' || !src.trim() || src.startsWith('Error')) throw new Error('AutoPic 이미지 생성에 실패했습니다.');
    // Never save a different chat if the user navigated away while generation was pending.
    // A reload of the same chat replaces the message object, but its slot marker stays.
    const { chat } = getContext();
    if (!chat.includes(message)) message = chat.find(item => [item.mes, ...(item.swipes || [])].some(text => slotIds(text).includes(slot.id)));
    const index = chat.indexOf(message);
    if (index < 0) { offerLostImage(src); return; }
    const record = slotRecord(message, slot.id) || slot.record;
    if (!writeSlot(message, slot.id, addSlotPage(record, { src, editText: prepared.editText || slot.record.editText || prepared.prompt, style: recentImageStyle(src) }))) {
        throw new Error('이미지 생성은 완료됐지만 원래 슬롯을 찾지 못했습니다.');
    }
    // Start loading the generated image without waiting for the chat save round trip.
    const display = renderMessageSlots(index, slot.id);
    await context.saveChat();
    if (slotIds(message.mes).includes(slot.id) && (!display || !display.rendered.includes(slot.id))) {
        console.warn('[AutoPic] Slot display failed', { slotId: slot.id, reason: display?.failed[slot.id] || 'marker-not-rendered' });
        toastr.warning('그림은 저장했지만 화면에 표시하지 못했습니다. 채팅을 다시 열어 주세요.', '오토픽');
    } else {
        toastr.success('AutoPic 이미지 생성 및 저장 완료');
    }
}

const pendingSlotRerolls = new Set();
async function rerollImageSlot(mesId, id) {
    const context = getContext(), message = context.chat?.[mesId];
    const record = slotRecord(message, id);
    if (!record?.editText) { toastr.warning('이 이미지의 생성 원문이 없습니다.'); return; }
    if (pendingSlotRerolls.has(id)) return;
    pendingSlotRerolls.add(id);
    try {
        await handleReroll(mesId, record.editText, `slot-${id}`, record.src || '', null, null, id);
    } catch (error) { toastr.error(error?.message || 'AutoPic 리롤 실패'); }
    finally { pendingSlotRerolls.delete(id); }
}

async function convertCurrentChatSlots() {
    if (extension_settings[extensionName]?.translationCompatibility !== 'slots') return;
    const context = getContext();
    const candidates = [];
    for (const [index, message] of context.chat.entries()) {
        if (message.is_user || !message.mes?.includes('data-autopic-id')) continue;
        const tags = [...message.mes.matchAll(/<img\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi)].map(match => match[0]);
        for (const tag of tags) {
            const template = document.createElement('template'); template.innerHTML = tag;
            const image = template.content.querySelector('img[data-autopic-id]');
            if (!image?.getAttribute('src')) continue;
            const pages = imageHistory(message, image.getAttribute('data-autopic-id')).map(src => ({ src, editText: imageRecord(message, src)?.editText || '', style: imageStyle(message, src) }));
            candidates.push({ index, message, tag, pages, style: imageStyle(message, image.getAttribute('src')), src: image.getAttribute('src'), editText: getAutopicImagePrompt(message, image) });
        }
    }
    if (!candidates.length) {
        const alreadyUsingSlots = context.chat.some(message => slotIds(message.mes).length > 0);
        toastr.info(alreadyUsingSlots
            ? '이미 번역용 방식을 사용 중인 이미지가 있습니다. 추가로 바꿀 예전 방식의 이미지는 없습니다.'
            : '이 채팅에는 바꿀 수 있는 예전 ‘글 사이’ 이미지가 없습니다. 메시지에 따로 삽입한 이미지와 일반 첨부 이미지는 대상이 아닙니다.');
        return;
    }
    if (!await showPopup(`현재 채팅에서 예전 방식으로 글 사이에 넣은 이미지 ${candidates.length}개를 번역용 방식으로 바꾸고 저장합니다. 그림과 위치는 유지됩니다. 각 메시지에서 지금 선택한 답변만 바꾸며, 화살표로 넘겨 볼 수 있는 다른 답변은 그대로 둡니다. 기존 번역은 다시 해야 할 수 있습니다. 진행할까요?`, POPUP_TYPE.CONFIRM)) return;
    if (getContext().chat !== context.chat || extension_settings[extensionName]?.translationCompatibility !== 'slots') return;
    const changed = new Set();
    for (const item of candidates) {
        if (context.chat[item.index] !== item.message) continue;
        const before = item.message.mes, slot = reserveSlot(item.message, item.tag, item.editText, item.src);
        if (!slot) continue;
        syncTranslation(item.message, before, text => text.replace(item.tag, () => slotMarkup(slot.id)));
        changed.add(item.index);
        writeSlot(item.message, slot.id, { ...slot.record, style: item.style, ...(item.pages.length > 1 ? { images: item.pages } : {}) });
    }
    // Notify the normal edit lifecycle only for this explicitly requested conversion.
    for (const index of changed) {
        const message = context.chat[index];
        await announceImageChange(index, message, !/data-autopic-id/.test(message.extra?.display_text));
        updateMessageBlock(index, message);
        renderMessageSlots(index);
    }
    if (changed.size) await context.saveChat();
    toastr.success('예전 방식의 이미지를 번역용으로 바꿨습니다. 이전 번역이 그대로 보이면 다시 번역해 주세요.');
}

function refreshAutopicMessageControls(mesId) {
    const id = Number(mesId);
    if (!Number.isInteger(id) || pendingControlFrames.has(id)) return;
    pendingControlFrames.set(id, requestAnimationFrame(() => {
        pendingControlFrames.delete(id);
        renderMessageSlots(id);
        observeAutopicMessageControls(id);
        addRerollButtonToMessage(id);
        addManualGenerateButtonToMessage(id);
        attachTagControls(id);
    }));
}

function observeAutopicMessageControls(mesId) {
    const numericMesId = Number(mesId);
    if (!Number.isInteger(numericMesId)) return;

    const messageElement = document.querySelector(`.mes[mesid="${numericMesId}"]`);
    if (!messageElement) return;

    if (autopicMessageObservers.has(messageElement)) return;

    let scheduled = false;
    const observer = new MutationObserver(() => {
        if (scheduled) return;
        scheduled = true;
        requestAnimationFrame(() => {
            scheduled = false;
            if (!messageElement.isConnected) { observer.disconnect(); return; }
            // Our own button insertions must not schedule another frame.
            observer.disconnect();
            // 앞 메시지를 지우면 ST가 번호를 당기므로 그때그때 읽는다.
            const id = Number(messageElement.getAttribute('mesid'));
            try {
                // 번역을 켜고 끄면 글이 통째로 다시 그려져 그림이나 그림 버튼이 빠진다.
                renderMessageSlots(id);
                attachTagControls(id);
                addRerollButtonToMessage(id);
                removeMobileToggleFromMessage(id);
            } finally { observer.observe(messageElement, { childList: true, subtree: true }); }
        });
    });

    observer.observe(messageElement, { childList: true, subtree: true });
    autopicMessageObservers.set(messageElement, observer);
}

function initializeAllAutopicMessageControls() {
    const context = getContext();
    if (!context?.chat) return;

    for (const [element, observer] of autopicMessageObservers) {
        if (!element.isConnected) { observer.disconnect(); autopicMessageObservers.delete(element); }
    }
    document.querySelectorAll('#chat .mes[mesid]').forEach(element => {
        refreshAutopicMessageControls(Number(element.getAttribute('mesid')), [150]);
    });
}

function scheduleInlineGalleryControlRefresh(mesId) { refreshAutopicMessageControls(mesId); }

function imageManagementButtons(mesId) {
    return `<button type="button" class="autopic-set-cover fa-solid fa-palette" title="지금 그림체의 표지로 지정" aria-label="지금 그림체의 표지로 지정"></button><button type="button" class="autopic-record-clean fa-solid fa-broom" data-mesid="${mesId}" title="사용하지 않는 생성 정보 정리 (현재 이미지·리롤 원문 유지)" aria-label="사용하지 않는 생성 정보 정리"></button><button type="button" class="autopic-record-clear fa-solid fa-eraser" data-mesid="${mesId}" title="이 메시지의 생성 정보 삭제 (이미지 유지)" aria-label="생성 정보 삭제"></button>`;
}

// Capture before ST's native overswipe emits IMAGE_SWIPED and invokes its generator.
function routeAutopicImageClick(event) {
    const control = event.target.closest?.('#chat .mes .autopic-page-turn, #chat .mes .autopic-delete-image, #chat .mes .autopic-image-reroll-button, #chat .mes .reroll-trigger, #chat .mes .mes_img_swipe_right, #chat .mes .mes_img_swipe_left, #chat .mes .mes_img_swipe_counter, #chat .mes .sd_message_gen, #chat .mes .mes_media_delete, #chat .mes .autopic-set-cover, #chat .mes .autopic-record-clean, #chat .mes .autopic-record-clear');
    if (!control) return;
    const block = control.closest('.mes'), mesId = Number(block.getAttribute('mesid'));
    const message = getContext().chat?.[mesId];
    if (!message) return;
    if (control.matches('.autopic-page-turn')) {
        event.preventDefault(); event.stopImmediatePropagation();
        turnImagePage(mesId, control);
        return;
    }
    if (control.matches('.autopic-delete-image')) {
        event.preventDefault(); event.stopImmediatePropagation();
        void deleteChatImage(mesId, control.closest('.autopic-tag-img-wrapper')?.querySelector('img'));
        return;
    }
    if (control.matches('.autopic-set-cover')) {
        event.preventDefault(); event.stopImmediatePropagation();
        const picture = control.closest('.autopic-tag-img-wrapper, .mes_media_container')?.querySelector('img');
        saveStyleCover(picture?.getAttribute('src') || '');
        return;
    }
    if (control.matches('.autopic-record-clean, .autopic-record-clear')) {
        event.preventDefault(); event.stopImmediatePropagation();
        void manageImageRecords(mesId, control.matches('.autopic-record-clear')); return;
    }
    if (control.matches('.mes_media_delete')) { migrateImageRecords(message); return; }
    const image = control.closest('.autopic-tag-img-wrapper')?.querySelector('img') || $(block).find('.mes_img_container:visible img.mes_img').get(0) || block.querySelector('img.mes_img');
    const slotId = control.closest('span[data-autopic-slot]')?.getAttribute('data-autopic-slot')
        || image?.getAttribute('data-autopic-slot')
        || (/^slot-([a-zA-Z0-9-]+)$/.exec(control.getAttribute('data-autopic-id') || image?.getAttribute('data-autopic-id') || '')?.[1]);
    if (slotId && control.matches('.reroll-trigger')) {
        event.preventDefault(); event.stopImmediatePropagation();
        void rerollImageSlot(mesId, slotId);
        return;
    }
    recoverGalleryRecords(message);
    migrateImageRecords(message);
    const src = control.getAttribute('data-image-src') || control.closest('.mes_media_container')?.querySelector('img')?.getAttribute('src') || selectedGallerySource(message) || image?.getAttribute('src') || '';
    const ownButton = control.matches('.autopic-image-reroll-button, .reroll-trigger');
    const owned = !!imageRecord(message, src) || !!image?.getAttribute('data-autopic-id');
    const swipeControl = control.matches('.mes_img_swipe_right, .mes_img_swipe_left, .mes_img_swipe_counter');
    // Owned gallery swipes need the saved source prompt in legacy generation too.
    if (!ownButton && (!owned || (!swipeControl && !isDirect(getNaiParams())))) return;
    if (control.matches('.mes_img_swipe_right, .mes_img_swipe_left')) {
        const [current, total] = (block.querySelector('.mes_img_swipe_counter')?.textContent || '').split('/').map(Number);
        const sources = gallerySources(message);
        const index = message.extra?.media_index ?? sources.findIndex(url => imageKey(url) === imageKey(src));
        const edge = control.matches('.mes_img_swipe_left') ? (index >= 0 ? index === 0 : current === 1) : (index >= 0 ? index === sources.length - 1 : current === total);
        if (!edge) return;
    }
    event.preventDefault(); event.stopImmediatePropagation();
    const prompt = imageRecord(message, src)?.editText || getAutopicImagePrompt(message, image) || control.getAttribute('data-prompt') || '';
    if (!prompt || prompt === 'AutoPic') { toastr.warning('이 이미지의 생성 원문이 없습니다. 원본 이미지 메타데이터를 불러와 주세요.'); return; }
    void handleReroll(mesId, prompt, image?.getAttribute('data-autopic-id'), src);
}
document.addEventListener('click', routeAutopicImageClick, true);

function addRerollButtonToMessage(mesId) {
    const $message = $(`.mes[mesid="${mesId}"]`);
    const message = getContext().chat?.[mesId];
    if (!message) return;
    recoverGalleryRecords(message);
    migrateImageRecords(message);
    const ownsImages = !!message.extra?.autopic_images || !!message.extra?.autopic_swipe_payloads;
    if (!ownsImages) return;
    $message.addClass('autopic-media-owner');
    const $controls = $message.find('.mes_img_controls');
    $controls.each(function() {
        const $this = $(this);
        const $media = $this.closest('.mes_media_container');
        let $aux = $media.children('.autopic-aux-controls');
        if (!$aux.length) { $aux = $('<div class="autopic-aux-controls autopic-aux-gallery"></div>'); $media.append($aux); }
        if (!$aux.find('.autopic-record-clean').length) $aux.append(imageManagementButtons(mesId));
        if (!$this.find('.autopic-image-reroll-button').length) {
            const rerollBtn = `<div title="다시 뽑기" class="right_menu_button fa-solid fa-rotate autopic-image-reroll-button interactable" role="button" tabindex="0"></div>`;
            
            const deleteBtn = $this.find('.mes_media_delete');
            if (deleteBtn.length) {
                $(rerollBtn).insertBefore(deleteBtn);
            } else {
                $this.append(rerollBtn);
            }
        }
        if (!$aux.find('.autopic-image-seed-save-button').length) {
            const old = $this.find('.autopic-image-seed-save-button').detach();
            $aux.prepend(old.length ? old : '<button type="button" title="시드 저장" aria-label="시드 저장" class="right_menu_button fa-solid fa-seedling autopic-image-seed-save-button interactable"></button>');
        }
        $aux.find('.autopic-record-clean, .autopic-record-clear').addClass('right_menu_button interactable');

    });
}
function removeMobileToggleFromMessage(mesId) {
    const $message = $(`.mes[mesid="${mesId}"]`);
    $message.find('.autopic-mobile-ui-toggle').remove();
}

/**
 * 스와이프 버튼 및 카운터 클릭 시 리롤 모달을 강제로 연결하는 함수
 */

function stripAutopicRuntimeMarkup(text) {
    const temp = document.createElement('div');
    temp.innerHTML = String(text ?? '');
    temp.querySelectorAll('img, script, style').forEach(node => node.remove());
    return decodeHtmlAttribute(temp.textContent || temp.innerText || String(text ?? ''))
        .replace(/\s+/g, ' ')
        .trim();
}

function getManualContextText(mesId, previous = 0) {
    return manualContext(getContext().chat || [], Number(mesId), previous, stripAutopicRuntimeMarkup);
}

function buildManualAutopicPrompt(mesId, options, paragraphs, library) {
    const refs = library.map(character => {
        const outfit = character.clothing;
        return '- ' + character.name + (outfit ? ' | <apchar_outfit>' + outfit + '</apchar_outfit>' : ' | no clothing reference');
    }).join('\n');
    const manual = getManualParams();
    const placementPrompt = manual.placementTemplates?.[options.placement] ?? MANUAL_PLACEMENT_PROMPTS[options.placement];
    const placementFormat = options.placement === 'free'
        ? 'Each <autopic> opening tag must have an after attribute set to one of these exact TARGET paragraph IDs: ' + paragraphs.map(p => p.id).join(', ') + '. The image goes after that paragraph.'
        : 'Each <autopic> opening tag must use after="bottom". All images go after the target message.';
    const task = '<autopic_manual_task>\n' +
        'The following request controls this task even if an example above shows a different count or placement.\n' +
        'Create exactly ' + options.count + ' DISTINCT illustrations as complete <autopic> blocks. Show different moments, actions or compositions, never alternate samples of the same scene.\n' +
        (options.request ? 'Scene request (prioritize this):\n<scene_request>' + options.request + '</scene_request>\n' : 'No scene request: choose suitable scenes from TARGET as usual.\n') +
        '<autopic_registered_characters>\nOnly these exact ref names are registered. Each apchar_outfit contains that character\'s saved clothing reference. Do not invent refs. AutoPic adds permanent appearance.\n' + (refs || '(none)') + '\n</autopic_registered_characters>\n' +
        getOutfitPrompt() + '\n' +
        '<chat_context>\n' + getManualContextText(mesId, options.previous) + '\n</chat_context>\n' +
        '<target_message>\n' + paragraphs.map(p => '[' + p.id + '] ' + p.text).join('\n\n') + '\n</target_message>\n' +
        '<autopic_placement>\nFollow these placement instructions for this request.\n' + placementPrompt + '\n' + placementFormat + '\n</autopic_placement>\n' +
        'Output only ' + options.count + ' complete <autopic> blocks with the required after attribute.\n</autopic_manual_task>';
    return composeManualPrompt(manual.template, task, manual.presetPrompt, getContext(), manual.promptRoles);
}

function hasExistingManualImages(message) {
    return hasManualArtifacts(message.mes) || gallerySources(message).some((src, i) => imageRecord(message, src) || message.extra?.autopic_swipe_payloads?.[i] || /(?:^|\/)autopic_/i.test(imageKey(src))) || !!message.extra?.autopic_last_payload;
}

function clearManualGallery(message) {
    const extra = message.extra;
    if (!extra) return;
    const sources = gallerySources(message);
    const owned = new Set(sources.filter((src, i) => imageRecord(message, src) || extra.autopic_swipe_payloads?.[i] || /(?:^|\/)autopic_/i.test(imageKey(src))).map(imageKey));
    if (Array.isArray(extra.media)) {
        const selected = selectedGallerySource(message);
        extra.media = extra.media.filter(item => !owned.has(imageKey(item.url)));
        extra.media_index = Math.max(0, extra.media.findIndex(item => item.url === selected));
    } else {
        const keep = sources.filter(src => !owned.has(imageKey(src)));
        extra.image_swipes = keep;
        extra.autopic_swipe_payloads = keep.map(src => imageRecord(message, src) ? {image:imageKey(src)} : null);
        if (owned.has(imageKey(extra.image))) {
            if (keep.length) extra.image = keep[0];
            else { delete extra.image; delete extra.inline_image; delete extra.title; }
        }
    }
    delete extra.autopic_last_payload;
}

function syncManualTranslation(message, oldText, newText, paragraphs, items, options) {
    message.mes = newText;
    syncTranslation(message, oldText, value => {
        const text = options.mode === 'replace' ? stripSlotLeftovers(removeManualArtifacts(value)) : value;
        const translated = manualParagraphs(text, stripAutopicRuntimeMarkup);
        // A translation may merge paragraphs. Preserve its text and place images at the bottom then.
        const mapped = translated.length === paragraphs.length ? items : items.map(item => ({...item, after:'bottom'}));
        return insertManualIllustrations(text, translated, mapped);
    });
}

function withoutImageSources(text) {
    return String(text ?? '').replace(/<img\b[^>]*data-autopic-id=[^>]*>/gi, tag => tag.replace(/\ssrc="[^"]*"/i, ''));
}

function captureAutopicTextTarget(context, message) {
    const { chat, chatId } = context;
    const rawSwipeId = message.swipe_id;
    const swipeId = Number(rawSwipeId ?? 0);
    const text = message.mes;
    const savedText = message.swipes?.[swipeId];

    return {
        text,
        swipeId,
        /** anyImage: 글 속 그림을 다른 그림으로 넘긴 것은 바뀐 것으로 치지 않는다. */
        isCurrent(mesId, anyImage = false) {
            const same = (a, b) => a === b || (anyImage && withoutImageSources(a) === withoutImageSources(b));
            const current = getContext();
            if (current.chat !== chat || current.chatId !== chatId) return false;
            if (mesId === undefined ? !chat.includes(message) : chat[mesId] !== message) return false;
            if (message.swipe_id !== rawSwipeId || !same(message.mes, text)) return false;
            if (!Number.isInteger(swipeId) || swipeId < 0) return false;

            const swipes = message.swipes;
            if (!same(swipes?.[swipeId], savedText)) return false;
            // ST can select the next swipe before its text has been generated.
            if (!Array.isArray(swipes) || swipes.length === 0) return swipeId === 0;
            return (rawSwipeId != null || swipes.length === 1) && typeof savedText === 'string';
        },
    };
}

async function handleManualGenerate(mesId) {
    if (manualGenerationBusy) { toastr.info('이미 수동 생성창이 열려 있거나 생성 중입니다.'); return; }
    if (!isDirect(getNaiParams()) && !SlashCommandParser.commands['sd']) {
        toastr.error('ST 이미지 생성 확장이 꺼져 있습니다. 확장을 켜거나 그림체 탭에서 NovelAI 직접 생성을 선택해 주세요.', '오토픽');
        return;
    }
    const context = getContext(), message = context.chat?.[Number(mesId)];
    if (!message || message.is_user) return;
    manualGenerationBusy = true;
    const target = captureAutopicTextTarget(context, message);
    const { text: oldText, swipeId } = target;
    const completed = [];
    let inserted = false;
    const assertCurrent = () => {
        if (!target.isCurrent()) throw new Error('답변이 바뀌었거나 아직 생성 중이라 수동 생성을 중단했습니다. 생성이 끝난 답변에서 다시 시도해 주세요.');
    };
    try {
        assertCurrent();
        const library = getCurrentAutopicCharacterPromptsForNai();
        const manual = getManualParams();
        const existing = hasExistingManualImages(message);
        const selectedOptions = await showManualGenerationOptions({theme:currentTheme(), styleText:styleStateText(styles.view()), existing, lastOptions:manual.lastOptions, popup:showPopup, popupType:POPUP_TYPE.CONFIRM, warn:text => toastr.warning(text)});
        if (!selectedOptions) return;
        assertCurrent();
        const { mode, ...preferences } = selectedOptions;
        manual.lastOptions = { ...manual.lastOptions, ...preferences, ...(existing ? { mode } : {}) };
        persist();

        const options = { ...selectedOptions };
        const baseText = options.mode === 'replace' ? removeManualArtifacts(oldText) : oldText;
        const paragraphs = manualParagraphs(baseText, stripAutopicRuntimeMarkup);
        if (!paragraphs.length && options.placement === 'free') options.placement = 'bottom';
        toastr.info('AutoPic 수동 생성: 장면별 프롬프트 작성 중...');
        const generatedText = await requestManualPrompt({profileId:liveProfileId(manual.profileId),
            prompt:buildManualAutopicPrompt(context.chat.indexOf(message), options, paragraphs, library),
            maxTokens:(Number(manual.maxTokens) || MANUAL_DEFAULTS.maxTokens) * options.count,
            generateRaw, profileService:ConnectionManagerRequestService});
        assertCurrent();
        const plan = parseManualPlan(generatedText, options.count, paragraphs, options.placement, text => {
            const parsed = parseAutopic(decodeHtmlAttribute(text), library, decodeHtmlAttribute);
            return {prompt:parsed?.prompt || '', naiPayload:parsed, editText:text};
        });
        let failure;
        for (let i = 0; i < plan.length; i++) {
            assertCurrent();
            toastr.info('AutoPic 삽화 생성 중... (' + (i+1) + '/' + plan.length + ')');
            try {
                const item = plan[i];
                const src = await sdCallWithRescale({quiet:'true'}, item.prepared.prompt, item.prepared.naiPayload);
                if (typeof src !== 'string' || !src.trim() || src.startsWith('Error')) throw new Error('이미지 생성에 실패했습니다.');
                completed.push({...item, src});
            } catch (error) { failure = error; break; }
        }
        assertCurrent();
        if (!completed.length) throw failure || new Error('완성된 삽화가 없습니다.');
        // Commit only after success: failed requests never remove existing illustrations.
        message.extra ??= {};
        if (options.mode === 'replace') clearManualGallery(message);
        const slots = extension_settings[extensionName].translationCompatibility === 'slots';
        const items = completed.map(item => {
            if (slots) { const id = createAutopicId(); return {...item, id, markup:slotMarkup(id)}; }
            return {...item, markup:createAutopicImageTag(item.src, item.prepared.editText, 'manual', message)};
        });
        const newText = insertManualIllustrations(baseText, paragraphs, items);
        syncManualTranslation(message, oldText, newText, paragraphs, items, options);
        inserted = true;
        if (typeof message.swipes?.[swipeId] === 'string') message.swipes[swipeId] = newText;
        for (const item of items) {
            if (slots) writeSlot(message, item.id, {src:item.src, editText:item.prepared.editText, style:recentImageStyle(item.src)});
            else message.extra.autopic_last_payload = {image:imageKey(item.src)};
        }
        cleanMessageImageRecords(message);
        if (message.swipe_info?.[swipeId]) message.swipe_info[swipeId].extra = structuredClone(message.extra);
        const index = context.chat.indexOf(message);
        updateMessageBlock(index, message);
        appendMediaToMessage(message, $('.mes[mesid="' + index + '"]'));
        renderMessageSlots(index);
        await context.saveChat();
        await announceImageChange(index, message);
        finishImageMessage(index);
        refreshAutopicMessageControls(index);
        if (failure) toastr.warning(items.length + '/' + plan.length + '개를 저장했습니다. 나머지는 생성하지 못했습니다: ' + (failure.message || failure));
        else toastr.success('AutoPic 삽화 ' + items.length + '개 생성 완료');
    } catch (error) {
        console.error('[AutoPic] Manual generation failed:', error);
        if (!inserted) for (const item of completed) offerLostImage(item.src);
        toastr.error(error?.message || 'AutoPic 수동 생성 중 오류가 발생했습니다.');
    } finally { manualGenerationBusy = false; }
}

async function handleReroll(mesId, currentPrompt, targetAutopicId = null, targetImageSrc = null, targetSwipeIdxHint = null, targetTextSwipeIdHint = null, targetSlotId = null) {
    currentPrompt = decodeHtmlAttribute(String(currentPrompt ?? ''));
    targetAutopicId = decodeHtmlAttribute(String(targetAutopicId ?? ''));
    targetImageSrc = decodeHtmlAttribute(String(targetImageSrc ?? ''));
    if (!isDirect(getNaiParams()) && !SlashCommandParser.commands['sd']) {
        toastr.error('ST 이미지 생성 확장이 꺼져 있습니다. 확장을 켜거나 그림체 탭에서 NovelAI 직접 생성을 선택해 주세요.', '오토픽');
        return;
    }
    
    const context = getContext();
    const message = context.chat[mesId];
    if (!message) return;
    targetSlotId ??= /^slot-([a-zA-Z0-9-]+)$/.exec(targetAutopicId)?.[1] || null;
    const target = captureAutopicTextTarget(context, message);
    const { text: initialText, swipeId: rerollSwipeId } = target;
    function canUpdateRerollTarget() {
        // Slots resolve their owning swipe by marker when the image completes.
        if (targetSlotId || target.isCurrent(mesId, true)) return true;
        toastr.warning('텍스트 답변이 바뀌었거나 아직 생성 중이라 삽화 리롤을 적용하지 않았습니다. 해당 답변에서 다시 시도해 주세요.');
        return false;
    }
    if (!canUpdateRerollTarget()) return;
    if (!targetSlotId) {
        recoverGalleryRecords(message);
        migrateImageRecords(message);
    }

    const insertType = extension_settings[extensionName].insertType;
    const picRegex = /<pic[^>]*\sprompt="([^"]*)"[^>]*?>/gi;
    const imgRegex = /<img[^>]+>/gi;
    const hasTargetImageSrc = !!targetImageSrc;
    const hintedTextSwipeId = targetTextSwipeIdHint == null ? null : Number(targetTextSwipeIdHint);
    const textSwipePayloads = Number.isInteger(hintedTextSwipeId)
        ? getAutopicTextSwipePayloads(message, hintedTextSwipeId)
        : [];
    
    let foundItems = [];
    const sourceRecord = targetSlotId ? slotRecord(message, targetSlotId) : targetImageSrc && imageRecord(message, targetImageSrc);
    if (targetSlotId && !sourceRecord?.editText) { toastr.warning('이 슬롯의 생성 원문이 없습니다.'); return; }
    const clickedImageTag = getAutopicImageTagById(initialText, targetAutopicId)
        || getAutopicImageTagBySrc(initialText, targetImageSrc);
    if (targetAutopicId && !targetSlotId && !clickedImageTag) {
        toastr.warning('현재 답변에서 선택한 삽화를 찾지 못했습니다. 이미지가 표시된 답변에서 다시 시도해 주세요.');
        return;
    }
    if (sourceRecord) {
        const prepared = preparePromptForGeneration(sourceRecord.editText);
        const tag = clickedImageTag;
        foundItems.push({ slotId: targetSlotId, originalTag: tag, prompt: prepared.editText, _parsedNaiPayload: prepared.naiPayload,
            _parsedPrompt: prepared.prompt, targetImageSrc, targetAutopicId, preventGlobalFallback: true,
            type: targetSlotId || tag ? 'tag' : 'swipe', swipeIdx: (() => { const i = gallerySources(message).findIndex(src => imageKey(src) === imageKey(targetImageSrc)); return i >= 0 ? i : undefined; })() });
    }

    if (!sourceRecord && textSwipePayloads.length > 0) {
        textSwipePayloads.forEach((savedPayload, idx) => {
            let resolvedNaiPayload = savedPayload?.naiPayload || null;
            let resolvedPrompt = resolvedNaiPayload?.prompt || '';
            let resolvedEditText = savedPayload?.editText || savedPayload?.rawAutopicTag || resolvedPrompt || '';

            if (savedPayload?.rawAutopicTag) {
                const reparsed = parseStructuredPicBlock(savedPayload.rawAutopicTag, savedPayload.rawAutopicTag.replace(/^<autopic[^>]*>|<\/autopic>$/gi, ''));
                resolvedNaiPayload = reparsed.naiPayload;
                resolvedPrompt = reparsed.prompt;
                resolvedEditText = savedPayload.editText || savedPayload.rawAutopicTag;
            } else if (!resolvedNaiPayload && savedPayload?.editText) {
                const reparsed = preparePromptForGeneration(savedPayload.editText);
                resolvedNaiPayload = reparsed.naiPayload;
                resolvedPrompt = reparsed.prompt;
                resolvedEditText = reparsed.editText;
            }

            foundItems.push({
                textSwipeId: hintedTextSwipeId,
                textSwipePromptIdx: idx,
                prompt: resolvedEditText,
                _parsedNaiPayload: resolvedNaiPayload,
                _parsedPrompt: resolvedPrompt,
                _savedPayload: savedPayload,
                type: 'swipe',
            });
        });
    }

    if (clickedImageTag && !foundItems.length) {
        const tempDiv = document.createElement('div');
        tempDiv.innerHTML = clickedImageTag;
        const imgEl = tempDiv.querySelector('img');
        const prompt = getAutopicImagePrompt(message, imgEl) || currentPrompt;
        const prepared = preparePromptForGeneration(prompt);

        foundItems.push({
            originalTag: clickedImageTag,
            prompt: prepared.editText || prompt,
            _parsedNaiPayload: prepared.naiPayload,
            _parsedPrompt: prepared.prompt,
            type: insertType === INSERT_TYPE.REPLACE ? 'tag' : 'swipe',
            targetAutopicId,
            targetImageSrc,
        });
    }

    // 0. 본문 내 <autopic> structured 블록 직접 파싱 (최우선)
    if (foundItems.length === 0 && !hasTargetImageSrc) {
        getStructuredRequestsFromText(stripAutopicImagesForStructuredScan(message.mes)).forEach(parsed => {
            if (parsed.prompt || parsed.naiPayload?.characterPrompts?.length > 0) {
                foundItems.push({
                    originalTag: parsed.fullTag,
                    prompt: parsed.editText,
                    _parsedNaiPayload: parsed.naiPayload,
                    _parsedPrompt: parsed.prompt,
                    type: insertType === INSERT_TYPE.REPLACE ? 'tag' : 'swipe',
                });
            }
        });
    }

    if (foundItems.length === 0 && currentPrompt && !hasTargetImageSrc) {
        getStructuredRequestsFromText(currentPrompt).forEach(parsed => {
            if (parsed.prompt || parsed.naiPayload?.characterPrompts?.length > 0) {
                foundItems.push({
                    originalTag: null,
                    prompt: parsed.editText,
                    _parsedNaiPayload: parsed.naiPayload,
                    _parsedPrompt: parsed.prompt,
                    type: insertType === INSERT_TYPE.REPLACE ? 'tag' : 'swipe',
                });
            }
        });
    }

    // 1. 본문 내 <pic> 태그 검색 (레거시)
    if (foundItems.length === 0) {
        let picMatches = [...message.mes.matchAll(picRegex)];
        picMatches.forEach(m => {
            foundItems.push({ 
                originalTag: m[0], 
                prompt: m[1], 
                _parsedNaiPayload: null,
                _parsedPrompt: m[1],
                type: insertType === INSERT_TYPE.REPLACE ? 'tag' : 'swipe' 
            });
        });
    }

    // 2. 본문 내 <img> 태그 검색 (이미 치환된 경우)
    let imgMatches = foundItems.length || clickedImageTag || hasTargetImageSrc ? [] : [...message.mes.matchAll(imgRegex)];
    imgMatches.forEach(m => {
        const fullTag = m[0];
        const tempDiv = document.createElement('div');
        tempDiv.innerHTML = fullTag;
        const imgEl = tempDiv.querySelector('img');
        const prompt = getAutopicImagePrompt(message, imgEl);
        
        if (prompt) {
            if (!foundItems.some(item => item.originalTag === fullTag)) {
                // img[title]에 저장된 editText로 재파싱 시도
                const reparseResult = (() => {
                    const structReq = getStructuredRequestsFromText(prompt);
                    if (structReq.length > 0) return { naiPayload: structReq[0].naiPayload, prompt: structReq[0].prompt };
                    return { naiPayload: null, prompt };
                })();
                foundItems.push({ 
                    originalTag: fullTag, 
                    prompt: prompt,
                    _parsedNaiPayload: reparseResult.naiPayload,
                    _parsedPrompt: reparseResult.prompt,
                    type: insertType === INSERT_TYPE.REPLACE ? 'tag' : 'swipe' 
                });
            }
        }
    });

    // 3. 메시지 extra 데이터 (이미 생성된 갤러리 이미지들)
    const shouldIncludeSwipeCandidates = foundItems.length === 0;
    const savedSwipePayloads = Array.isArray(message.extra?.autopic_swipe_payloads)
        ? message.extra.autopic_swipe_payloads
        : [];
    const imageSwipes = gallerySources(message);
    const swipeCandidateCount = Math.max(imageSwipes.length, savedSwipePayloads.length);
    const normalizedTargetImageSrc = normalizeImageSwipeSrc(targetImageSrc);
    const hintedSwipeIdx = targetSwipeIdxHint == null ? null : Number(targetSwipeIdxHint);
    const targetSwipeIdxFromHint = Number.isInteger(hintedSwipeIdx) && hintedSwipeIdx >= 0 && hintedSwipeIdx < swipeCandidateCount
        ? hintedSwipeIdx
        : -1;
    const targetSwipeIdxFromSrc = normalizedTargetImageSrc
        ? imageSwipes.findIndex(src => normalizeImageSwipeSrc(src) === normalizedTargetImageSrc)
        : -1;
    const targetSwipeIdx = targetSwipeIdxFromSrc !== -1 ? targetSwipeIdxFromSrc : targetSwipeIdxFromHint;
    const swipeCandidateIndexes = targetSwipeIdx !== -1
        ? [targetSwipeIdx]
        : hasTargetImageSrc
        ? []
        : Array.from({ length: swipeCandidateCount }, (_, index) => index);

    if (!sourceRecord && shouldIncludeSwipeCandidates && message.extra && swipeCandidateCount > 0) {
        const structuredSource = foundItems.find(i => i._parsedNaiPayload);
        for (const sIdx of swipeCandidateIndexes) {
            const src = imageSwipes[sIdx] || '';
            const savedPayload = imageRecord(message, src) || resolveRecord(message, savedSwipePayloads[sIdx]) || null;
            const isTargetedSwipeWithoutPayload = targetSwipeIdx !== -1 && !savedPayload;

            let resolvedNaiPayload = null;
            let resolvedPrompt = message.extra.title || currentPrompt || "";
            let resolvedEditText = savedPayload?.editText || currentPrompt || '';
            if (savedPayload?.editText) resolvedPrompt = savedPayload.editText;

            if (!resolvedNaiPayload && savedPayload?.rawAutopicTag) {
                // rawAutopicTag를 현재 캐릭터 등록 정보로 새로 파싱 (태그 변경 반영)
                const reparsed = parseStructuredPicBlock(savedPayload.rawAutopicTag, savedPayload.rawAutopicTag.replace(/^<autopic[^>]*>|<\/autopic>$/gi, ''));
                resolvedNaiPayload = reparsed.naiPayload;
                resolvedPrompt = reparsed.prompt;
                resolvedEditText = savedPayload.editText || savedPayload.rawAutopicTag;
            }

            if (!resolvedNaiPayload && savedPayload?.editText) {
                const reparsed = preparePromptForGeneration(savedPayload.editText);
                if (reparsed.naiPayload) {
                    resolvedNaiPayload = reparsed.naiPayload;
                    resolvedPrompt = reparsed.prompt;
                    resolvedEditText = reparsed.editText;
                }
            }

            if (!resolvedNaiPayload && savedPayload?.naiPayload) {
                resolvedNaiPayload = savedPayload.naiPayload;
                resolvedPrompt = savedPayload.naiPayload.prompt || resolvedPrompt;
                resolvedEditText = savedPayload.editText || resolvedEditText;
            }

            if (!resolvedNaiPayload && !isTargetedSwipeWithoutPayload && structuredSource?._parsedNaiPayload) {
                resolvedNaiPayload = structuredSource._parsedNaiPayload;
                resolvedPrompt = structuredSource._parsedPrompt || resolvedPrompt;
                resolvedEditText = structuredSource.prompt || resolvedEditText;
            }

            foundItems.push({
                swipeIdx: sIdx,
                prompt: resolvedEditText,
                _parsedNaiPayload: resolvedNaiPayload,
                _parsedPrompt: resolvedPrompt,
                _savedPayload: savedPayload,
                targetImageSrc: src,
                preventGlobalFallback: isTargetedSwipeWithoutPayload,
                type: 'swipe',
            });
        }
    }


    if (foundItems.length === 0) {
        foundItems.push({ 
            originalTag: null, 
            prompt: currentPrompt || "",
            _parsedNaiPayload: null,
            _parsedPrompt: currentPrompt || "",
            type: insertType === INSERT_TYPE.REPLACE ? 'tag' : 'swipe' 
        });
    }

    let selectedIdx = 0;
    const targetMatchIdx = foundItems.findIndex(item =>
        (targetAutopicId && item.targetAutopicId === targetAutopicId) ||
        (targetImageSrc && (item.targetImageSrc === targetImageSrc || message.extra?.image_swipes?.[item.swipeIdx] === targetImageSrc))
    );
    const initialMatchIdx = targetMatchIdx !== -1
        ? targetMatchIdx
        : foundItems.findIndex(item => item.prompt === currentPrompt);
    if (initialMatchIdx !== -1) selectedIdx = initialMatchIdx;

    let editedPrompts = foundItems.map(item => item.prompt);

    const dialog = el('div', `ap-root ap-dialog theme-${currentTheme()}`);
    dialog.append(dialogTitle('다시 뽑기'));
    const styleView = styles.view();
    let styleId = '';
    if (styleView.direct && styleView.styles.length) {
        const field = el('label', 'ap-field', '그림체'), select = el('select', 'ap-input');
        select.add(new Option(`지금 설정 (${styleStateText(styleView)})`, ''));
        for (const style of styleView.styles) select.add(new Option(`이번만 ${style.name}`, style.id));
        select.addEventListener('change', () => { styleId = select.value; });
        field.append(select);
        dialog.append(field);
    } else dialog.append(el('p', 'ap-help ap-first', `그림체: ${styleStateText(styleView)}`));
    foundItems.forEach((item, idx) => {
        const box = el('div', 'ap-reroll-item'), label = el('label'), radio = el('input'), text = el('textarea', 'ap-input');
        radio.type = 'radio';
        radio.name = 'autopic_reroll_choice';
        radio.checked = idx === selectedIdx;
        radio.hidden = foundItems.length === 1;
        radio.addEventListener('change', () => { selectedIdx = idx; });
        label.append(radio, document.createTextNode(foundItems.length === 1 ? '프롬프트' : `${idx + 1}번 그림`));
        text.rows = foundItems.length === 1 ? 7 : 3;
        text.value = String(item.prompt ?? '');
        text.setAttribute('aria-label', `${idx + 1}번 그림 프롬프트`);
        text.addEventListener('input', () => { editedPrompts[idx] = text.value; });
        text.addEventListener('focus', () => { radio.checked = true; selectedIdx = idx; });
        box.append(label, text);
        dialog.append(box);
    });

    const result = await showPopup(dialog, POPUP_TYPE.CONFIRM, '', { okButton: '다시 뽑기', cancelButton: '취소', wide: true, allowVerticalScrolling: true });

    if (result && canUpdateRerollTarget()) {
        const finalPrompt = editedPrompts[selectedIdx];
		const targetItem = foundItems[selectedIdx];
		const reparsedFinalPrompt = resolveRerollGenerationPrompt(finalPrompt, targetItem, message, currentPrompt);
        let generationPrompt = reparsedFinalPrompt;

		if (!generationPrompt.naiPayload && /<autopic\b/i.test(decodeHtmlAttribute(generationPrompt.prompt))) {
			const repairedPrompt = preparePromptForGeneration(generationPrompt.prompt);
			if (repairedPrompt.naiPayload) {
				generationPrompt = repairedPrompt;
			} else {
				console.warn('[AutoPic] Reroll found an <autopic> block but could not parse it:', generationPrompt.prompt);
			}
		}

		if (!generationPrompt.prompt && !generationPrompt.naiPayload?.characterPrompts?.length) toastr.warning('프롬프트가 비어 있어 그리지 않았습니다.', '오토픽');
		else {

            try {
                toastr.info("이미지 생성 중...");
                if (targetItem.slotId) {
                    await generateImageSlot(context, message, { id: targetItem.slotId, record: sourceRecord }, generationPrompt, styleId);
                    return;
                }
                const resultUrl = await sdCallWithRescale(
                    { quiet: 'true' },
                    generationPrompt.prompt,
                    generationPrompt.naiPayload,
                    styleId,
                );
                if (!target.isCurrent(mesId, true)) {
                    if (typeof resultUrl === 'string' && resultUrl.trim() && !resultUrl.startsWith('Error')) offerLostImage(resultUrl);
                    return;
                }
                
                if (typeof resultUrl === 'string' && !resultUrl.startsWith('Error')) {
                    // 고른 그림이 있던 자리(글 속 / 메시지 아래)를 따른다. 자리를 모를 때만 삽입 방식을 본다.
                    const inText = /^<img\b/i.test(targetItem.originalTag || '')
                        || (extension_settings[extensionName].insertType === INSERT_TYPE.REPLACE && !Number.isInteger(targetItem.swipeIdx));
                    const scrollState = inText
                        ? captureMessageScrollState(mesId)
                        : null;
                    let keepTranslation = true;


                    if (inText) {
                        // 다음 재생성에서도 구조 전체를 복원할 수 있도록
                        // 원본 프롬프트는 message.extra에 보존한다
                        const titleForTag = generationPrompt.editText || generationPrompt.prompt || '';
                        const template = document.createElement('template');
                        template.innerHTML = targetItem.originalTag || '';
                        const oldImage = template.content.querySelector('img'), oldSrc = oldImage?.getAttribute('src');
                        const tagId = oldImage?.getAttribute('data-autopic-id') || `tag-${createAutopicId()}`;
                        if (oldSrc && !imageRecord(message, oldSrc)) rememberImage(message, oldSrc, getAutopicImagePrompt(message, oldImage));
                        addImageHistory(message, tagId, oldSrc, resultUrl);
                        const newTag = createAutopicImageTag(resultUrl, titleForTag, 'tag', message, tagId);
                        const before = message.mes;
                        message.mes = targetItem.originalTag
                            ? replaceExactAutopicTargetOrAppend(message.mes, targetItem.originalTag, newTag)
                            : replaceFirstAutopicImageOrAppend(message.mes, newTag);
                        if (targetItem.originalTag) syncTranslation(message, before, text => text.replace(targetItem.originalTag, () => newTag));
                        keepTranslation = !!message.extra?.display_text?.includes(newTag);
                    } 

                    else {
                        if (!message.extra) message.extra = {};
                        // A gallery reroll adds a page; only tag replacement replaces an image.
                        // Do not write ST's legacy aliases when modern media is active.
                        if (!ST_MEDIA.MEDIA_TYPE?.IMAGE) {
                            if (!Array.isArray(message.extra.image_swipes)) message.extra.image_swipes = [...gallerySources(message)];
                            message.extra.image_swipes.push(resultUrl);
                        }
                        const storedPayload = buildStoredAutopicPayload(generationPrompt, message, resultUrl);
                        if (!ST_MEDIA.MEDIA_TYPE?.IMAGE) {
                            if (!Array.isArray(message.extra.autopic_swipe_payloads)) message.extra.autopic_swipe_payloads = [];
                            message.extra.autopic_swipe_payloads.push(storedPayload);
                        }
                        if (Number.isInteger(targetItem.textSwipeId) && Number.isInteger(targetItem.textSwipePromptIdx)) {
                            if (!message.extra.autopic_text_swipe_payloads || typeof message.extra.autopic_text_swipe_payloads !== 'object') {
                                message.extra.autopic_text_swipe_payloads = {};
                            }
                            const key = String(targetItem.textSwipeId);
                            if (!Array.isArray(message.extra.autopic_text_swipe_payloads[key])) {
                                message.extra.autopic_text_swipe_payloads[key] = [];
                            }
                            message.extra.autopic_text_swipe_payloads[key].push(storedPayload);
                            if (!message.extra.autopic_text_swipe_payloads_by_hash || typeof message.extra.autopic_text_swipe_payloads_by_hash !== 'object') {
                                message.extra.autopic_text_swipe_payloads_by_hash = {};
                            }
                            const hash = getAutopicTextSwipeHash(message, targetItem.textSwipeId);
                            message.extra.autopic_text_swipe_payloads_by_hash[hash] = message.extra.autopic_text_swipe_payloads[key];
                        }
                        message.extra.autopic_last_payload = storedPayload;
                        if (!ST_MEDIA.MEDIA_TYPE?.IMAGE) message.extra.image = resultUrl;
                        message.extra.title = isDirect(getNaiParams()) ? 'AutoPic' : generationPrompt.editText;
                        message.extra.inline_image = true;
                    }

                    if (inText && typeof message.swipes?.[rerollSwipeId] === 'string') {
                        message.swipes[rerollSwipeId] = message.mes;
                    }
                    if (!inText) syncGalleryMedia(message, resultUrl, null, ST_MEDIA);
                    updateMessageBlock(mesId, message);
                    if (inText) {
                        scheduleMessageScrollRestore(scrollState);
                    }
                    if (!inText) {
                        appendMediaToMessage(message, $(`.mes[mesid="${mesId}"]`));
                        observeAutopicMessageControls(mesId);
                        addRerollButtonToMessage(mesId);
                        scheduleInlineGalleryControlRefresh(mesId, [0, 50, 150, 350]);
                    }
                    cleanMessageImageRecords(message);
                    await context.saveChat();
                    await announceImageChange(Number(mesId), message, keepTranslation);
                    finishImageMessage(mesId);
                    if (inText) {
                        scheduleMessageScrollRestore(scrollState);
                    }
                    
                    toastr.success(inText ? "새 그림을 넣었습니다. 이전 그림은 그림 아래 화살표로 볼 수 있습니다." : "새 이미지 페이지가 추가되었습니다.");
                } else {
                    toastr.error('그림을 만들지 못했습니다. ST 이미지 생성 확장의 설정을 확인해 주세요.', '오토픽');
                }
            } catch (e) { 
                console.error(e);
                toastr.error(e?.message || '이미지 생성 중 오류 발생.');
            }
        }
    }
}

/**
 * /sd 커맨드 실행.
 * cfg_rescale은 fetch 인터셉터(installNaiFetchInterceptor)가
 * /api/novelai/generate-image 요청을 가로채서 자동으로 주입하므로
 * 여기서는 별도 처리가 필요 없다.
 */
async function sdCallWithRescale(args, prompt, naiPayload = null, styleId = '') {
    const previous = generation.queue;
    let release;
    generation.queue = new Promise(resolve => { release = resolve; });
    generation.waiting++;
    scheduleUiSync();
    await previous;
    generation.waiting--;
    generation.active = true;
    generation.startedAt = Date.now();
    scheduleUiSync();
    try {
        const nai = withStyle(getNaiParams(), styleId);
        const { active, modified, styles: available } = styles.view();
        const styleName = styleId ? available.find(style => style.id === styleId)?.name : active && `${active.name}${modified ? ' (수정됨)' : ''}`;
        const src = await requestImage(args, prompt, naiPayload, nai);
        if (typeof src === 'string' && src.trim() && !src.startsWith('Error')) {
            if (isDirect(nai)) rememberStyleImage(nai, styleId || (!modified && active?.id), src);
            rememberRecentImage(src, styleName);
        }
        return src;
    } finally {
        generation.active = false;
        release();
        scheduleUiSync();
    }
}

async function requestImage(args, prompt, naiPayload, nai) {
    if (isDirect(nai)) {
        // Structured requests own their character list. Plain/old pic inputs still need
        // the library which the legacy interceptor used to inject automatically.
        const payload = naiPayload ?? preparePromptForGeneration(prompt).naiPayload ?? {
            prompt, characterPrompts: getCurrentAutopicCharacterPromptsForNai(),
        };
        return generateDirect({
            nai, prompt, payload, library: getCurrentAutopicCharacterPromptsForNai(), context: getContext(),
            getHeaders: getRequestHeaders, saveImage: saveBase64AsFile,
        });
    }
    const previousPendingNaiPayload = pendingNaiPayload;
    pendingNaiPayload = naiPayload;

    try {
        return await SlashCommandParser.commands['sd'].callback(args, prompt);
    } finally {
        pendingNaiPayload = previousPendingNaiPayload;
    }
}

function preparePromptForGeneration(promptText) {
    const text = decodeHtmlAttribute(String(promptText ?? '')).trim();
    const parsed = parseAutopic(text, getCurrentAutopicCharacterPromptsForNai(), decodeHtmlAttribute);
    if (parsed) return {prompt: parsed.prompt, naiPayload: parsed, editText: text};
    if (text === 'AutoPic') throw new Error('이미지 생성 원문을 찾지 못했습니다.');

    return {
        prompt: text,
        naiPayload: null,
        editText: text,
    };
}

function resolveRerollGenerationPrompt(finalPrompt, targetItem, message, currentPrompt) {
    return preparePromptForGeneration(finalPrompt);
}

function buildStoredAutopicPayload(generationPrompt, message, src) {
    return rememberImage(message, src, generationPrompt?.editText || generationPrompt?.prompt || '', recentImageStyle(src));
}

function applyTheme(theme) {
    $('#autopic_settings_container').removeClass(THEMES.map(name => `theme-${name}`).join(' ')).addClass(`theme-${theme}`);
}
function findPicRequests(message) {
    let regex;
    try {
        const rawRegex = regexFromString(extension_settings[extensionName].promptInjection.regex);
        regex = new RegExp(rawRegex.source, rawRegex.flags.includes('g') ? rawRegex.flags : rawRegex.flags + 'g');
    } catch (e) {
        regex = /<pic[^>]*\sprompt="([^"]*)"[^>]*?>/g;
    }
    return extractPicRequests(stripAutopicImagesForStructuredScan(message.mes), regex);
}

eventSource.on(event_types.MESSAGE_RECEIVED, () => {
    if (!extension_settings[extensionName] || extension_settings[extensionName].insertType === INSERT_TYPE.DISABLED) return;
    const message = getContext().chat.at(-1);
    if (message && !message.is_user) drawReply(message, findPicRequests(message));
});

// ST는 답변이 중간에 끊기거나 멈추면 MESSAGE_RECEIVED를 보내지 않을 때가 있고, 태그가 잘려 오기도 한다.
// 답변이 끝난 뒤 그리지 못한 태그가 남았으면 조용히 넘어가지 않고 알려 준다.
const startedTags = new Set();
let replyTurn = null;
eventSource.on(event_types.GENERATION_STARTED, (type, _options, dryRun) => {
    if (dryRun || type === 'quiet' || type === 'impersonate') return;
    const { chat, chatId } = getContext();
    startedTags.clear();
    replyTurn = { chatId, before: chat.at(-1)?.mes, stopped: false };
});
eventSource.on(event_types.GENERATION_STOPPED, () => { if (replyTurn) replyTurn.stopped = true; });
eventSource.on(event_types.GENERATION_ENDED, () => {
    const turn = replyTurn;
    replyTurn = null;
    if (turn) setTimeout(() => { if (!replyTurn) reportMissedTags(turn); }, 1500);
});

function reportMissedTags({ chatId, before, stopped }) {
    const context = getContext(), message = context.chat?.at(-1);
    if (extension_settings[extensionName]?.insertType === INSERT_TYPE.DISABLED || context.chatId !== chatId) return;
    if (!message || message.is_user || message.is_system || message.mes === before) return;
    const missed = findPicRequests(message).filter(request => !startedTags.has(request.fullTag));
    if (missed.length) {
        toastr.warning('답변에 그림 태그가 있지만 답변이 중간에 멈춰 그리지 않았습니다. 여기를 누르면 그립니다.', '오토픽', { timeOut: 15000, extendedTimeOut: 8000, onclick: () => {
            const { chat } = getContext();
            if (chat.includes(message)) drawReply(message, findPicRequests(message).filter(request => !startedTags.has(request.fullTag)));
        } });
        return;
    }
    const text = decodeHtmlAttribute(String(message.mes || '')), count = pattern => (text.match(pattern) || []).length;
    if (stopped || count(/<autopic\b/gi) <= count(/<\/autopic>/gi)) return;
    toastr.warning(context.powerUserSettings?.trim_sentences
        ? '그림 태그가 잘려서 그리지 못했습니다. ST 설정의 ‘불완전한 문장 자르기’가 태그를 자를 수 있으니 꺼 주세요.'
        : '그림 태그가 끝까지 오지 않아 그리지 못했습니다. AI 답변이 중간에 끊겼거나 최대 응답 길이가 모자랐을 수 있습니다.', '오토픽', { timeOut: 12000 });
}

/** 그리는 동안 채팅을 다시 불러오면 같은 답변도 새 객체가 된다. 같은 자리의 같은 글이면 그 답변으로 본다. */
function currentReply(message, { chatId, index, text }) {
    const { chat, chatId: currentId } = getContext();
    if (chat.includes(message)) return message;
    const candidate = currentId === chatId ? chat[index] : null;
    return candidate && !candidate.is_user && candidate.mes === text ? candidate : null;
}

function drawReply(message, picRequests) {
    if (picRequests.length === 0) return;
    const context = getContext();
    for (const request of picRequests) startedTags.add(request.fullTag);

    if (useImageSlots()) {
        // Reserve synchronously, before CHARACTER_MESSAGE_RENDERED starts translation.
        const work = [];
        for (const request of picRequests) {
            const before = message.mes, source = sourceTag(before, request.fullTag);
            const slot = reserveSlot(message, source, request.editText || request.prompt);
            if (!slot) continue;
            syncTranslation(message, before, text => source ? text.replace(source, () => slotMarkup(slot.id)) : text);
            work.push({ request, slot });
        }
        // 스트리밍이 아니면 답변이 아직 화면에 없다. 그때는 ST가 곧 이 글로 그린다.
        const index = context.chat.indexOf(message);
        if (document.querySelector(`#chat .mes[mesid="${index}"]`)) updateMessageBlock(index, message);
        void (async () => {
            try {
                await context.saveChat();
            } catch (error) { console.warn('[AutoPic] Slot save failed', error); }
            // 한 장이 실패해도 나머지는 계속 만든다.
            for (const { slot, request } of work) {
                try { await generateImageSlot(context, message, slot, request); }
                catch (error) { toastr.error(error?.message || 'AutoPic 이미지 생성 실패', '오토픽'); }
            }
        })();
        return;
    }

    const origin = { chatId: context.chatId, index: context.chat.indexOf(message), text: message.mes };
    setTimeout(() => generateForMessage(message, picRequests, origin).catch(error => {
        console.error('[AutoPic] 오류:', error);
        toastr.error(error?.message || '이미지 생성 과정에서 오류가 발생했습니다.', '오토픽');
    }), 200);
}

/** 그림만 담은 메시지를 채팅 끝에 추가한다. 다음 답변의 프롬프트에는 들어가지 않는다. */
async function postImageMessage(context, source, { src, editText }) {
    const post = {
        name: source.name, is_user: false, is_system: true, send_date: source.send_date, mes: '', extra: {},
        ...(source.force_avatar ? { force_avatar: source.force_avatar } : {}),
        ...(source.original_avatar ? { original_avatar: source.original_avatar } : {}),
    };
    rememberImage(post, src, editText, recentImageStyle(src));
    if (ST_MEDIA.MEDIA_TYPE?.IMAGE) syncGalleryMedia(post, src, null, ST_MEDIA);
    else Object.assign(post.extra, { image: src, image_swipes: [src], inline_image: true });
    context.chat.push(post);
    const index = context.chat.length - 1;
    context.addOneMessage(post);
    await eventSource.emit(event_types.CHARACTER_MESSAGE_RENDERED, index, 'extension');
}

async function generateForMessage(message, picRequests, origin) {
    const context = getContext();
    message = currentReply(message, origin);
    if (!message) return;
    const insertType = currentInsertType(extension_settings[extensionName]);
    const textSwipeId = getCurrentTextSwipeId(message);
    const total = picRequests.length;
    const done = [], failures = [];
    toastr.info(total === 1 ? '그림을 만들고 있습니다.' : `그림 ${total}장을 만들고 있습니다.`, '오토픽');

    for (const request of picRequests) {
        const prompt = String(request.prompt || '').trim();
        if (!prompt && !request.naiPayload?.characterPrompts?.length) continue;
        try {
            const src = await sdCallWithRescale({ quiet: 'true' }, prompt, request.naiPayload);
            if (typeof src !== 'string' || !src.trim() || src.startsWith('Error')) throw new Error('이미지 생성 확장이 그림을 돌려주지 않았습니다.');
            done.push({ src, fullTag: request.fullTag, editText: request.editText || prompt });
        } catch (error) {
            console.error('[AutoPic] Generation failed:', error);
            failures.push(error?.message || '알 수 없는 오류');
        }
    }
    if (failures.length) toastr.error(`${total}장 중 ${failures.length}장을 만들지 못했습니다. ${failures[0]}`, '오토픽');
    if (!done.length) return;

    // 만드는 동안 채팅을 옮기거나 답변을 넘겼으면 다른 글을 덮어쓰지 않는다.
    message = currentReply(message, origin);
    const index = getContext().chat.indexOf(message);
    if (!message || getCurrentTextSwipeId(message) !== textSwipeId) {
        for (const item of done) offerLostImage(item.src);
        return;
    }

    message.extra ??= {};
    let text = message.mes;
    if (insertType === INSERT_TYPE.REPLACE) {
        done.forEach((item, i) => {
            text = replaceOrAppendAutopicTag(text, item.fullTag, createAutopicImageTag(item.src, item.editText, `tag-${i}`, message));
        });
    } else {
        for (const item of done) text = replaceOrAppendAutopicTag(text, item.fullTag, '').trim();
    }

    if (insertType === INSERT_TYPE.INLINE) {
        const legacyMedia = !ST_MEDIA.MEDIA_TYPE?.IMAGE;
        const payloads = done.map(item => buildStoredAutopicPayload({ editText: item.editText }, message, item.src));
        if (legacyMedia) {
            message.extra.image_swipes = [...gallerySources(message), ...done.map(item => item.src)];
            message.extra.autopic_swipe_payloads = [...(message.extra.autopic_swipe_payloads || []), ...payloads];
            message.extra.image = done.at(-1).src;
        } else for (const item of done) syncGalleryMedia(message, item.src, null, ST_MEDIA);
        message.extra.inline_image = true;
        message.extra.title = isDirect(getNaiParams()) ? 'AutoPic' : done.at(-1).editText;
        message.extra.autopic_last_payload = payloads.at(-1);
        message.mes = text;
        (message.extra.autopic_text_swipe_payloads ??= {})[String(textSwipeId)] = payloads;
        (message.extra.autopic_text_swipe_payloads_by_hash ??= {})[hashAutopicTextSwipeContent(text)] = payloads;
    } else if (insertType === INSERT_TYPE.REPLACE) {
        message.extra.title = isDirect(getNaiParams()) ? 'AutoPic' : done.at(-1).editText;
    }
    message.mes = text;
    if (typeof message.swipes?.[textSwipeId] === 'string') message.swipes[textSwipeId] = text;

    cleanMessageImageRecords(message);
    updateMessageBlock(index, message);
    if (insertType === INSERT_TYPE.INLINE) appendMediaToMessage(message, $(`.mes[mesid="${index}"]`));
    if (insertType === INSERT_TYPE.NEW_MESSAGE) for (const item of done) await postImageMessage(context, message, item);
    await context.saveChat();
    await eventSource.emit(event_types.MESSAGE_UPDATED, index);
    finishImageMessage(index);
    toastr.success(done.length === 1 ? '그림을 넣었습니다.' : `그림 ${done.length}장을 넣었습니다.`, '오토픽');
}

// ── 글 속 그림 넘기기 ─────────────────────────────────────────
// 파일이 지워진 그림. 이번 접속 동안만 기억하므로 파일을 되돌리면 새로고침 뒤 다시 보인다.
const missingImages = new Set();
function getImagePages(message, image) {
    const slotId = image.getAttribute('data-autopic-slot'), slot = slotId && slotRecord(message, slotId);
    const all = slotId ? slot?.images || [] : imageHistory(message, image.getAttribute('data-autopic-id')).map(src => ({ src }));
    const key = imageKey(image.getAttribute('src')), exists = page => !missingImages.has(imageKey(page.src));
    const pages = all.filter(exists);
    // 보던 그림이 지워졌다면 그 자리에 올 그림.
    const position = all.findIndex(page => imageKey(page.src) === key);
    const substitute = pages[Math.min(all.slice(0, Math.max(position, 0)).filter(exists).length, pages.length - 1)];
    return { slotId, pages, substitute, index: pages.findIndex(page => imageKey(page.src) === key) };
}

/** 지워진 그림은 남은 그림으로 바꾸고, 남은 그림이 없으면 자리에 글자만 남긴다. 글과 생성 원문은 그대로 둔다. */
function hideMissingImage(image) {
    const mesId = Number(image.closest('#chat .mes')?.getAttribute('mesid')), message = getContext().chat?.[mesId];
    if (!message) return;
    // 채팅을 여는 중에는 버튼 틀이 붙기 전에 여기로 올 수 있다.
    if (!image.closest('.autopic-tag-img-wrapper')) attachTagControls(mesId);
    if (!image.closest('.autopic-tag-img-wrapper')) return;
    const { substitute, ...found } = getImagePages(message, image);
    if (substitute && (found.slotId || !manualGenerationBusy)) showImagePage(mesId, message, image, substitute, found);
    else updateImagePager(message, image);
}

/** 연결이 잠깐 끊긴 것과 구분하려고 서버가 '파일 없음'이라고 답할 때만 지워진 것으로 보고, 최근 그림에서도 뺀다. */
async function isMissingFile(src) {
    if (!src || new URL(src, document.baseURI).origin !== location.origin) return false;
    const response = await fetch(src, { method: 'HEAD', cache: 'no-store' }).catch(() => null);
    if (response?.status !== 404) return false;
    forgetImageFile(src);
    return true;
}

const isStyleImage = (style, key) => [style.cover, style.lastImage].some(image => image && imageKey(image) === key);

/** 파일이 없어진 그림을 최근 그림과 그림체 표지에서 뺀다. */
function forgetImageFile(src) {
    const key = imageKey(src), settings = extension_settings[extensionName];
    const inRecent = settings.recentImages?.some(item => imageKey(item.src) === key);
    const owners = (getNaiParams().stylePresets || []).filter(style => isStyleImage(style, key));
    missingImages.add(key);
    if (inRecent) settings.recentImages = settings.recentImages.filter(item => imageKey(item.src) !== key);
    for (const style of owners) for (const field of ['cover', 'lastImage']) if (style[field] && imageKey(style[field]) === key) delete style[field];
    if (inRecent || owners.length) persist();
}

async function deleteImageFile(src) {
    const response = await fetch('/api/images/delete', { method: 'POST', headers: getRequestHeaders(), body: JSON.stringify({ path: imageKey(src) }) }).catch(() => null);
    if (!response?.ok && response?.status !== 404) return false;
    forgetImageFile(src);
    return true;
}

/** 글에서 그림 자리를 빼고, 그 때문에 겹친 빈 줄을 정리한다. */
function withoutImagePlace(text, markup) {
    const at = typeof text === 'string' ? text.indexOf(markup) : -1;
    if (at < 0) return text;
    const before = text.slice(0, at), after = text.slice(at + markup.length);
    if (!after.trim()) return before.trimEnd();
    if (!before.trim()) return after.trimStart();
    return /\n\s*$/.test(before) && /^\s*\n/.test(after) ? `${before.trimEnd()}\n\n${after.trimStart()}` : before + after;
}

/** 글 사이 그림 한 장, 또는 그 자리에 쌓인 그림을 모두 지운다. */
async function deleteChatImage(mesId, image) {
    const context = getContext(), { chat } = context, message = chat[mesId], src = image?.getAttribute('src');
    if (!message || !src) return;
    const slotId = image.getAttribute('data-autopic-slot');
    const isBusy = () => manualGenerationBusy || (slotId && pendingSlotRerolls.has(slotId));
    if (isBusy()) { toastr.info('그림 만들기가 끝난 뒤에 지울 수 있습니다.', '오토픽'); return; }
    const stacked = getImagePages(message, image).pages, count = stacked.length;
    const keys = [src, ...stacked.map(page => page.src)].map(imageKey);
    const covers = (getNaiParams().stylePresets || []).filter(style => keys.some(key => isStyleImage(style, key))).map(style => `‘${style.name}’`);
    const root = el('div', `ap-root ap-dialog theme-${currentTheme()}`);
    root.append(dialogTitle('그림 삭제'), el('p', 'ap-help ap-first', '그림 파일까지 지우며 되돌릴 수 없습니다.'));
    if (covers.length) root.append(el('p', 'ap-help', `이 자리에 ${covers.join(', ')}의 표지로 쓰는 그림이 있습니다. 그 그림을 지우면 표지도 사라집니다.`));
    const result = await showPopup(root, POPUP_TYPE.CONFIRM, '', {
        okButton: count > 1 ? '이 그림만 삭제' : '삭제', cancelButton: '취소',
        customButtons: count > 1 ? [{ text: `${count}장 모두 삭제`, result: POPUP_RESULT.CUSTOM1 }] : [],
    });
    if (result !== POPUP_RESULT.AFFIRMATIVE && result !== POPUP_RESULT.CUSTOM1) return;
    if (getContext().chat !== chat || chat[mesId] !== message || !image.isConnected || image.getAttribute('src') !== src || isBusy()) {
        toastr.warning('그동안 채팅이나 그림이 바뀌어 지우지 않았습니다. 다시 눌러 주세요.', '오토픽');
        return;
    }
    const { pages, index } = getImagePages(message, image);
    const rest = result === POPUP_RESULT.CUSTOM1 ? [] : pages.filter((_, i) => i !== index);
    const removed = result === POPUP_RESULT.CUSTOM1 ? pages.map(page => page.src) : [src];
    if (rest.length) {
        if (!slotId) message.extra.autopic_image_history[image.getAttribute('data-autopic-id')] = rest.map(page => page.src);
        showImagePage(mesId, message, image, rest[Math.max(0, Math.min(index, rest.length - 1))], { slotId, pages: rest });
        cleanMessageImageRecords(message);
        await context.saveChat();
    } else {
        const markup = slotId ? slotMarkup(slotId) : getAutopicImageTagById(message.mes, image.getAttribute('data-autopic-id')) || getAutopicImageTagBySrc(message.mes, src);
        if (!markup || !message.mes.includes(markup)) { toastr.warning('답변 글에서 이 그림의 자리를 찾지 못해 지우지 않았습니다.', '오토픽'); return; }
        const swipeId = getCurrentTextSwipeId(message), scrollState = captureMessageScrollState(mesId);
        const before = message.mes, order = slotIds(before);
        message.mes = withoutImagePlace(before, markup);
        if (typeof message.swipes?.[swipeId] === 'string') message.swipes[swipeId] = message.mes;
        syncTranslation(message, before, text => withoutImagePlace(slotId ? restoreSlotMarkup(text, slotId, order) : text, markup));
        cleanMessageImageRecords(message);
        updateMessageBlock(mesId, message);
        await context.saveChat();
        await announceImageChange(mesId, message);
        finishImageMessage(mesId);
        scheduleMessageScrollRestore(scrollState);
    }
    const done = await Promise.all(removed.map(deleteImageFile)), failed = done.filter(ok => !ok).length;
    if (failed) toastr.warning(`채팅에서는 뺐지만 그림 파일 ${failed}개는 지우지 못했습니다.`, '오토픽');
    else toastr.success(removed.length > 1 ? `그림 ${removed.length}장을 지웠습니다.` : '그림을 지웠습니다.', '오토픽');
}

async function checkMissingImage({ target: image }) {
    if (!(image instanceof HTMLImageElement) || !image.closest('#chat .mes_text') || !(image.dataset.autopicId || image.dataset.autopicSlot)) return;
    const src = image.getAttribute('src');
    if (await isMissingFile(src) && image.isConnected && image.getAttribute('src') === src) hideMissingImage(image);
}
document.addEventListener('error', checkMissingImage, true);

function updateImagePager(message, image) {
    const { pages, index } = getImagePages(message, image), wrapper = image.parentElement;
    wrapper.classList.toggle('autopic-image-missing', missingImages.has(imageKey(image.getAttribute('src'))));
    let pager = wrapper.querySelector('.autopic-pager');
    if (pages.length < 2 || index < 0) { pager?.remove(); return; }
    if (!pager) {
        pager = document.createElement('span');
        pager.className = 'autopic-pager';
        pager.innerHTML = '<button type="button" class="autopic-page-turn fa-solid fa-chevron-left" data-step="-1" title="이전 그림" aria-label="이전 그림"></button><span class="autopic-page-count" aria-live="polite"></span><button type="button" class="autopic-page-turn fa-solid fa-chevron-right" data-step="1" title="다음 그림" aria-label="다음 그림"></button>';
        wrapper.append(pager);
    }
    const [previous, count, next] = pager.children, text = `${index + 1} / ${pages.length}`;
    if (count.textContent !== text) count.textContent = text;
    previous.disabled = index === 0;
    next.disabled = index === pages.length - 1;
}

let pageSaveTimer;
function turnImagePage(mesId, control) {
    const message = getContext().chat[mesId], image = control.closest('.autopic-tag-img-wrapper')?.querySelector('img');
    if (!image) return;
    const found = getImagePages(message, image);
    const page = found.index < 0 ? null : found.pages[found.index + Number(control.dataset.step)];
    if (page) showImagePage(mesId, message, image, page, found);
}

function showImagePage(mesId, message, image, page, { slotId, pages }) {
    const { chat } = getContext(), wrapper = image.closest('.autopic-tag-img-wrapper');
    if (slotId) {
        writeSlot(message, slotId, { ...page, images: pages });
        renderMessageSlots(mesId);
    } else {
        // 직접 그리기는 시작할 때의 글에 그림을 넣으므로 그동안 글을 바꾸지 않는다.
        if (manualGenerationBusy) { toastr.info('직접 그리기가 끝난 뒤에 넘길 수 있습니다.', '오토픽'); return; }
        const tag = getAutopicImageTagById(message.mes, image.getAttribute('data-autopic-id'));
        if (!tag) return;
        const swap = text => typeof text === 'string' ? text.replace(tag, () => tag.replace(/\ssrc="[^"]*"/i, () => ` src="${escapeHtmlAttribute(page.src)}"`)) : text;
        const swipeId = getCurrentTextSwipeId(message);
        const before = message.mes;
        message.mes = swap(before);
        if (typeof message.swipes?.[swipeId] === 'string') message.swipes[swipeId] = message.mes;
        syncTranslation(message, before, swap);
        // 글을 다시 그리지 않고 그림만 바꿔 스크롤과 다른 확장의 화면을 그대로 둔다.
        image.setAttribute('src', page.src);
        for (const button of wrapper.querySelectorAll('[data-image-src]')) button.setAttribute('data-image-src', page.src);
        wrapper.querySelector('.reroll-trigger')?.setAttribute('data-prompt', getAutopicImagePrompt(message, image));
        updateImagePager(message, image);
    }
    clearTimeout(pageSaveTimer);
    pageSaveTimer = setTimeout(() => { if (getContext().chat === chat) getContext().saveChat(); }, 500);
}

async function attachTagControls(mesId) {
    const context = getContext();
    const message = context.chat[mesId];
    if (!message || message.is_user) return;

    const $mesBlock = $(`.mes[mesid="${mesId}"]`);
    const $images = $mesBlock.find('.mes_text img');

    $images.each(function() {
        const $img = $(this);
        
        if ($img.parent().hasClass('autopic-tag-img-wrapper')) { updateImagePager(message, this); return; }
        
        const src = $img.attr('src') || "";
        const title = getAutopicImagePrompt(message, this);
        const hasAutopicId = $img.attr('data-autopic-id');

        const isAutopicImg = hasAutopicId || !!imageRecord(message, src); 

        if (isAutopicImg && src) {
            if (!hasAutopicId) {
                $img.attr('data-autopic-id', `tag-recovered-${Date.now()}`);
            }
            const autopicId = $img.attr('data-autopic-id') || "";

            const element = this.hasAttribute('data-autopic-slot') ? 'span' : 'div';
            $img.wrap(`<${element} class="autopic-tag-img-wrapper"></${element}>`);
            
            const $controls = $(`<${element} class="autopic-tag-controls"></${element}>`);
            const $btn = $(`<${element} class="autopic-control-btn reroll-trigger fa-solid fa-rotate interactable" title="다시 뽑기" aria-label="다시 뽑기" role="button" tabindex="0"></${element}>`);
            const $seedBtn = $('<button type="button" class="autopic-save-seed-trigger fa-solid fa-seedling interactable" title="시드 저장" aria-label="시드 저장"></button>');
            $btn.attr('data-mesid', mesId);
            $btn.attr('data-prompt', title);
            $btn.attr('data-autopic-id', autopicId);
            $btn.attr('data-image-src', src);
            $seedBtn.attr('data-image-src', src);
            $controls.append($btn, `<${element} class="autopic-control-btn autopic-delete-image fa-solid fa-trash-can interactable" title="그림 삭제" aria-label="그림 삭제" role="button" tabindex="0"></${element}>`);
            const $aux = $(`<${element} class="autopic-aux-controls autopic-aux-tag"></${element}>`).append($seedBtn, imageManagementButtons(mesId));
            $img.after($controls, $aux);
            updateImagePager(message, this);
        }
    });
}
