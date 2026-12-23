import { el, icon, dialogTitle } from './style-ui.mjs';
import { thumbnail } from './folders.mjs';

// 봇 프로필과 월드인포를 읽어 외형 태그를 뽑는다. ST 접근은 모두 바깥에서 넘겨받는다.
export const CHARACTER_TAG_PROMPT = `You convert character profiles into appearance tags for NovelAI image generation. You do not roleplay or explain.

TAG STYLE:
- English Danbooru tags, lowercase, comma-separated, spaces instead of underscores. Prefer established Danbooru tags over vague English descriptions (thick eyebrows, hair slicked back, epaulettes). 
- No sentences, weights, brackets, quality tags, artist tags, backgrounds or poses.
- No facial expressions, moods (smile, expressionless, looking away) and no shoulders (broad shoulders), even if the profile mentions them.
- Do not use several tags for the same characteristic.
- Use only what the profile states or clearly implies. Do not invent scars, jewelry or colors. If hair or eye color is missing, omit it.

APPEARANCE, in this order:
1. boy / girl / other (never 1boy or 1girl)
2. Existing-franchise characters only: the Danbooru character tag, e.g. name (series)
3. Age impression and overall impression: mature male, manly, elegant
4. Height, build and body proportions: tall, lean, muscular, adult, aged up, toned male. For adults, add one bust tag if the profile states the size (flat chest, small breasts, medium breasts, large breasts). It is a body measurement like height, so include it even if it is written under an NSFW heading, and ignore everything else there. If the chest is usually bound or hidden, tag how it looks in the usual outfit.
5. Eyes:
   - color, and distinctive iris or pupil features if there are any
   - shape: always include it when the profile describes it or clearly establishes it as a permanent feature. Use a specific tag:
     tsurime (upturned outer corners), tareme (downturned outer corners), jitome (flat upper eyelids), sanpaku (white visible above or below the iris)
6. Hair, one or more tags for each:
   - color and length
   - front bangs: a specific tag such as blunt bangs, parted bangs, swept bangs or asymmetrical bangs, not just "bangs"
   - back hair, how it is actually worn: hair down, low ponytail, high ponytail, half updo, hair bun
   - texture, if it has one: straight hair, wavy hair, curly hair, messy hair
   - styling and distinctive details: hair slicked back, streaked hair, ahoge, sidelocks
   Always give bangs and back hair as separate tags. If an original character's profile does not describe them, choose one coherent, recognizable hairstyle that suits the person.
7. Face: eyebrows, facial hair, skin
8. Permanent marks and non-human features: scar, mole, tattoo, horns, tail

OUTFIT, separate from appearance:
- The usual outfit in this order: clothing from the outermost to the innermost layer, then bottoms, accessories and footwear: charcoal suit jacket, dark gray vest, white collared shirt, charcoal pants, silk necktie, leather shoes.
- Include colors and materials only when the profile states or clearly establishes them.
- Choose one representative outfit. Leave it empty if the profile gives no clothing.

HOW MANY TAGS:
- Existing-franchise character: the model already knows the design. Keep 12-25 appearance tags centered on the character tag and the traits that identify them, then the signature outfit.
- Original character: the model knows nothing. Aim for 15-25 specific appearance tags covering eyes, hair, face and build, so the same person is drawn every time.
- Accuracy matters more than the number. Never add meaningless filler to reach it.

EXAMPLE, existing franchise:
appearance: girl, frieren, elf, petite, green eyes, white hair, long hair, parted bangs, twintails, straight hair, thick eyebrows, pointy ears
outfit: white capelet, striped shirt, white skirt, black pantyhose, belt, red earrings, brown boots
EXAMPLE, original:
appearance: girl, mature female, tall, slender, large breasts, amber eyes, tsurime, ash brown hair, shoulder-length hair, wavy hair, swept bangs, side part, half updo, thin eyebrows, tan skin, mole under eye
outfit: long beige coat, black turtleneck, high-waist pants, thin gold necklace, ankle boots`;

/** 예전 기본 지시문(3.11.2까지, 3.11.3, 3.11.4, 3.11.5~3.12.0, 3.13.1까지, 3.13.17까지)인지 알아본다. 고치지 않고 쓰던 사람만 새 기본 지시문으로 바꿔 준다. */
export function isPreviousTagPrompt(text) {
    let hash = 0;
    for (const char of text) hash = (hash * 31 + char.codePointAt(0)) | 0;
    return [973445823, 2145976104, 231922973, -612711965, -168572101, -1755435983].includes(hash);
}

/** 자동 그림 지시문이 이 요청에는 끼어들지 않도록 알아보는 표시. */
export const CHARACTER_TASK_TAG = '<autopic_character_task>';

const outputFormat = (personas, chat) => `OUTPUT:
Return only the blocks below, one block per person, nothing else. Keep each name exactly as written in the profile, in its original language.
<character name="NAME">
<appearance>tag, tag, tag</appearance>
<outfit>tag, tag, tag</outfit>
</character>
Output every person whose looks are described in the material. Skip places, groups, items${personas ? '' : ", and the user's own persona"}. If one profile describes several people, output each of them.${personas ? '\nEach persona_profile is one person: output one block for it, with NAME exactly as in its name attribute.' : ''}${chat ? `
chat_log is the ongoing story, oldest message first. Use it to find people and their looks, including unnamed side characters. For someone without a name, use the short label the story gives them (e.g. 여관 주인). Take lasting looks and the outfit from it, not injuries, dirt, wetness, poses or emotions of the moment.
If the user request says whom to output, output only those people.` : ''}`;

const cleanText = value => String(value || '')
    .replace(/<(style|script)\b[\s\S]*?<\/\1>/gi, '')
    .replace(/<img\b[^>]*>/gi, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

/** 봇 카드에서 외형이 적힐 만한 칸만 모은다. 첫 메시지는 길어서 앞부분만 쓴다. */
export function profileText(card) {
    const data = { ...card, ...card?.data };
    return [['Description', data.description], ['Personality', data.personality], ['Scenario', data.scenario], ['First message', cleanText(data.first_mes).slice(0, 3000)]]
        .map(([label, value]) => [label, cleanText(value)])
        .filter(([, value]) => value)
        .map(([label, value]) => `[${label}]\n${value}`)
        .join('\n\n');
}

export function buildTaggingMessages({ template, profile, personas, chat, entries, kind, work, note }) {
    const kinds = {
        fandom: `These are existing-franchise characters${work ? ` from: ${work}` : ''}. Use their Danbooru character tag if you know it.`,
        original: 'These are original characters. Do not use any franchise character tag.',
        auto: 'Decide for each person whether they are an existing-franchise character. Use a character tag only when you are certain.',
    };
    const parts = [kinds[kind] || kinds.auto];
    if (profile) parts.push(`<bot_profile name="${profile.name}">\n${profile.text}\n</bot_profile>`);
    for (const persona of personas) parts.push(`<persona_profile name="${persona.name}">\n${persona.text}\n</persona_profile>`);
    for (const entry of entries) parts.push(`<world_info title="${entry.title}">\n${cleanText(entry.content)}\n</world_info>`);
    if (chat.length) parts.push(`<chat_log>\n${chat.map(message => `[#${message.id} ${message.name}]\n${message.text}`).join('\n\n')}\n</chat_log>`);
    if (note) parts.push(`User request (takes priority): ${note}`);
    return [
        { role: 'system', content: `${template}\n\n${outputFormat(personas.length > 0, chat.length > 0)}` },
        { role: 'user', content: `${CHARACTER_TASK_TAG}\n${parts.join('\n\n')}\n</autopic_character_task>` },
    ];
}

/** 읽을 채팅 범위: last(마지막만), previous(마지막과 그 이전 count개), one(id번 하나만). 숨긴 메시지는 messages에 없다. */
export function pickChat(messages, { range, count, id }) {
    if (range === 'one') return messages.filter(message => message.id === id);
    return messages.slice(range === 'last' ? -1 : -(count + 1));
}

const cleanTags = value => {
    const seen = new Set();
    return String(value || '').replace(/<[^>]*>/g, '').split(/[,\n]/)
        .map(tag => tag.replace(/^[\s\-*•"'`]+|[\s"'`.]+$/g, '').replace(/_/g, ' '))
        .filter(tag => tag && !/^(?:none|n\/a|empty|unknown)$/i.test(tag) && !seen.has(tag.toLowerCase()) && seen.add(tag.toLowerCase()))
        .join(', ');
};

const quote = text => {
    const line = String(text).replace(/\s+/g, ' ').trim();
    return line.length > 200 ? `${line.slice(0, 200)}…` : line;
};

/** 외형 태그가 없는 답변이 왜 그런지 나눠서 알려 준다. */
function badReplyText(source) {
    if (!source.trim()) return 'AI가 빈 답변을 보냈습니다. 최대 토큰이 모자라거나 AI 서비스가 막았을 수 있습니다. 최대 토큰을 늘려도 같으면 막혔을 가능성이 큽니다.';
    if (/<think(?:ing)?>/i.test(source) || (/<character\b/i.test(source) && !/<\/character>/i.test(source))) return 'AI 답변이 중간에 끊겼습니다. 최대 토큰을 늘려 주세요.';
    if (/<character\b/i.test(source)) return 'AI가 이름이나 외형 태그를 비워서 보냈습니다. 고른 자료에 외형 설명이 있는지 확인하거나 다시 시도해 주세요.';
    if (/\b(?:I(?:'|’)?m sorry|I apologi[sz]e|I (?:can(?:'|’)?t|cannot|won(?:'|’)?t)|(?:I(?:'|’)?m|I am) (?:not able|unable)|unable to (?:help|assist|fulfill|comply))\b|죄송|도와드릴 수 없|도와 드릴 수 없|응할 수 없|(?:제공|생성|작성)할 수 없/i.test(source)) return `AI가 거절했습니다. AI 답변: “${quote(source)}”`;
    return `AI가 정해진 형식으로 답하지 않았습니다. 다시 시도해 주세요. AI 답변: “${quote(source)}”`;
}

/** ST는 연결 프로필 오류를 'API request failed'로 감싸고 진짜 이유를 cause에 넣는다. */
export function requestErrorText(error) {
    let root = error;
    for (let depth = 0; root?.cause && depth < 5; depth++) root = root.cause;
    const reason = quote(root?.message || (typeof root === 'string' ? root : ''));
    if (/block|safety|prohibited|moderation|content.?(?:filter|policy)|flagged/i.test(reason)) return `AI 서비스가 내용을 막았습니다. (${reason})`;
    if (/text empty|no candidate|no message generated/i.test(reason)) return `AI가 빈 답변을 보냈습니다. 최대 토큰이 모자라거나 AI 서비스가 막았을 수 있습니다. (${reason})`;
    return `AI 연결에 실패했습니다. 연결 프로필을 확인해 주세요.${reason ? ` (${reason})` : ''}`;
}

export function parseCharacterTags(text) {
    const source = String(text || '').replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi, '');
    const people = [...source.matchAll(/<character\b[^>]*?\bname\s*=\s*(["'])(.*?)\1[^>]*>([\s\S]*?)(?:<\/character>|(?=<character\b)|$)/gi)].map(([, , name, body]) => {
        const read = tag => cleanTags(new RegExp(`<${tag}>([\\s\\S]*?)(?:</${tag}>|$)`, 'i').exec(body)?.[1]);
        return { name: name.trim(), prompt: read('appearance'), clothing: read('outfit') };
    }).filter(person => person.name && person.prompt);
    if (!people.length) throw new Error(badReplyText(source));
    // 마지막 사람이 닫히지 않았으면 답변이 중간에 끊긴 것이다.
    people.cut = !/<\/character>/i.test(source.slice(source.toLowerCase().lastIndexOf('<character')));
    return people;
}

export function field(label, control, help) {
    const node = el('label', 'ap-field', label);
    node.append(control);
    if (help) node.append(el('small', '', help));
    return node;
}
export function checkbox(checked, label) {
    const input = el('input', 'ap-check');
    input.type = 'checkbox';
    input.checked = checked;
    if (label) input.setAttribute('aria-label', label);
    return input;
}
export function textarea(value, rows, placeholder = '') {
    const node = el('textarea', 'ap-input');
    Object.assign(node, { value, rows, placeholder });
    return node;
}
export function button(label, className, onClick) {
    const node = el('button', `ap-button ${className}`.trim(), label);
    node.type = 'button';
    node.addEventListener('click', onClick);
    return node;
}

/**
 * 고르기 → 뽑기 → 확인·수정 → 저장을 한 창에서 처리한다.
 * loadBook(name)은 [{ id, title, content, disabled }]를 돌려준다. messages는 [{ id, name, text }], text는 정리 전 원문이다.
 */
export function createTaggerDialog({ name: owner, profile: source, personas: allPersonas, pickPersonas, messages, cleanMessage, existing, folders, books, allBooks, loadBook, substitute, getTemplate, connection, request, onSave }) {
    const root = el('div', 'ap-root ap-dialog ap-tagger'), stage = el('div', 'ap-stack');
    const profile = cleanText(substitute(source));
    const personas = allPersonas.map(persona => ({ ...persona, text: cleanText(substitute(persona.text)), shown: persona.current, use: false }));
    const usedPersonas = () => personas.filter(persona => persona.use);
    const state = { useProfile: !!profile, picked: new Map(), kind: 'auto', work: '', note: '', chat: { use: false, range: 'previous', count: 3, id: messages.at(-1)?.id ?? 0 }, query: '', books: new Map(), folder: '', folderName: '', aiOpen: false, job: 0 };
    root.append(dialogTitle(`${owner} · AI로 외형 뽑기`), stage);

    // 이 둘은 스크롤과 상관없이 보이도록 창 맨 아래 줄에 둔다.
    const summary = el('p', 'ap-help ap-tagger-summary');
    const run = button('외형 태그 뽑기', 'ap-primary', () => void extract());
    const error = el('p', 'ap-help is-error');
    error.setAttribute('role', 'alert');
    const chatInfo = el('p', 'ap-help');
    const readChat = () => (state.chat.use ? pickChat(messages, state.chat) : [])
        .map(message => ({ ...message, text: cleanMessage(message.text) })).filter(message => message.text);
    const updateSummary = () => {
        const chat = readChat(), noChat = state.chat.use && !chat.length;
        chatInfo.classList.toggle('is-error', noChat);
        chatInfo.textContent = noChat ? '읽을 메시지가 없습니다. 번호가 틀렸거나, 숨겼거나 글이 없는 메시지입니다.'
            : chat.length ? `${chat.map(message => `#${message.id} ${message.name}`).slice(0, 6).join(', ')}${chat.length > 6 ? ' 등' : ''} · 메시지 ${chat.length}개를 읽습니다.` : '';
        const length = (state.useProfile ? profile.length : 0) + usedPersonas().reduce((sum, persona) => sum + persona.text.length, 0) + [...state.picked.values()].reduce((sum, entry) => sum + entry.content.length, 0)
            + chat.reduce((sum, message) => sum + message.text.length, 0);
        summary.textContent = length ? `AI에게 약 ${length.toLocaleString()}자를 보냅니다.` : '읽을 자료를 하나 이상 골라 주세요.';
        run.disabled = !length || noChat;
    };

    const bookList = el('div', 'ap-book-list');
    function renderBooks() {
        const query = state.query.trim().toLocaleLowerCase();
        bookList.replaceChildren();
        for (const [name, entries] of state.books) {
            const shown = entries.filter(entry => !query || `${entry.title}\n${entry.content}`.toLocaleLowerCase().includes(query));
            bookList.append(el('div', 'ap-mini-title', `${name} · ${entries.length}개`));
            if (!shown.length) bookList.append(el('p', 'ap-help', entries.length ? '찾는 항목이 없습니다.' : '항목이 없습니다.'));
            for (const entry of shown) {
                const key = `${name}\n${entry.id}`, row = el('label', `ap-book-row${entry.disabled ? ' is-off' : ''}`), input = checkbox(state.picked.has(key)), copy = el('span');
                // 미리보기에서는 <% … %> 코드를 뺀다. AI에게 보내는 내용은 그대로다.
                const title = entry.title + (entry.disabled ? ' (꺼진 항목)' : ''), preview = entry.content.replace(/<%[\s\S]*?(?:%>|$)/g, ' ').replace(/\s+/g, ' ').trim();
                copy.append(el('strong', '', title), el('small', '', preview.slice(0, 120)));
                row.title = `${title}\n${preview.slice(0, 400)}`;
                input.addEventListener('change', () => {
                    if (input.checked) state.picked.set(key, { title: entry.title, content: substitute(entry.content) });
                    else state.picked.delete(key);
                    updateSummary();
                });
                row.append(input, copy);
                bookList.append(row);
            }
        }
        if (!state.books.size) bookList.append(el('p', 'ap-empty', '이 봇에 연결된 월드인포가 없습니다. 위에서 다른 월드인포를 고를 수 있습니다.'));
    }
    async function openBook(name) {
        if (!name || state.books.has(name)) return;
        try { state.books.set(name, await loadBook(name)); }
        catch { error.textContent = `월드인포 ‘${name}’을(를) 읽지 못했습니다.`; error.scrollIntoView({ block: 'nearest' }); }
        renderBooks();
    }

    function showChoose() {
        state.job++;
        error.textContent = '';
        summary.hidden = run.hidden = false;
        const sources = el('div', 'ap-sources');
        const sourceRow = (title, help, checked, enabled, onChange, image, iconName) => {
            const row = el('label', `ap-book-row${enabled ? '' : ' is-empty'}`), input = checkbox(checked), copy = el('span');
            input.disabled = !enabled;
            input.addEventListener('change', () => { onChange(input.checked); updateSummary(); });
            copy.append(el('strong', '', title), el('small', '', help));
            row.append(input, thumbnail(image, iconName), copy);
            return row;
        };
        const personaRow = persona => {
            const row = sourceRow(`내 페르소나 · ${persona.name}`, persona.text ? persona.text.replace(/\s+/g, ' ').slice(0, 90) : '설명이 비어 있음',
                persona.use, !!persona.text, on => { persona.use = on; if (on) void openBook(persona.book); }, persona.image, 'fa-user');
            // 지금 쓰는 페르소나는 늘 보이는 줄이라 체크만 끈다.
            if (persona.current) return row;
            const remove = button('', 'ap-book-remove', event => {
                event.preventDefault();
                persona.use = persona.shown = false;
                renderSources();
                updateSummary();
            });
            remove.title = '목록에서 빼기';
            remove.setAttribute('aria-label', `${persona.name}: 목록에서 빼기`);
            remove.append(icon('fa-xmark'));
            row.append(remove);
            return row;
        };
        function renderSources() {
            sources.replaceChildren(
                sourceRow('봇 프로필', profile ? '설명, 성격, 시나리오, 첫 메시지' : '비어 있음', state.useProfile, !!profile, on => { state.useProfile = on; }, '', 'fa-id-card'),
                chatBox,
                ...personas.filter(persona => persona.shown).map(personaRow),
            );
            if (personas.some(persona => !persona.current)) {
                const more = button('다른 페르소나 추가', 'ap-source-add', () => void choosePersonas());
                more.prepend(icon('fa-plus'));
                sources.append(more);
            }
        }
        async function choosePersonas() {
            const picked = await pickPersonas(personas.map(persona => ({
                item: persona, name: persona.name, image: persona.image, inside: persona.use, disabled: !persona.text,
                note: persona.text ? persona.title || persona.text.replace(/\s+/g, ' ').slice(0, 90) : '설명이 비어 있습니다.',
            })));
            if (!picked) return;
            for (const persona of personas) {
                if (picked.has(persona) && !persona.use) void openBook(persona.book);
                persona.use = picked.has(persona);
                persona.shown = persona.current || persona.use;
            }
            renderSources();
            updateSummary();
        }

        const chatBox = el('div'), chatFields = el('div', 'ap-field-grid'), chatOptions = el('div', 'ap-chat-options');
        const range = el('select', 'ap-input');
        for (const [value, label] of [['last', '마지막 메시지만'], ['previous', '마지막 메시지와 그 이전 여러 개'], ['one', '메시지 하나만 (번호로 고르기)']]) range.add(new Option(label, value));
        range.value = state.chat.range;
        const number = (value, min, max, onInput) => {
            const input = el('input', 'ap-input');
            Object.assign(input, { type: 'number', min, max, step: 1, value });
            input.addEventListener('input', () => { onInput(input.value === '' ? NaN : Math.trunc(Number(input.value))); updateSummary(); });
            return input;
        };
        const countField = field('이전 메시지 개수', number(state.chat.count, 1, 50, value => { state.chat.count = Math.min(50, Math.max(1, value || 1)); }), '1~50개');
        const idField = field('메시지 번호', number(state.chat.id, 0, messages.at(-1)?.id ?? 0, value => { state.chat.id = value; }), `메시지 옆에 보이는 # 번호. 마지막은 #${messages.at(-1)?.id ?? 0}`);
        const showChat = () => {
            chatOptions.hidden = !state.chat.use;
            chatFields.hidden = state.chat.range === 'last';
            countField.hidden = state.chat.range !== 'previous';
            idField.hidden = state.chat.range !== 'one';
            note.placeholder = state.chat.use ? '예: 방금 나온 여관 주인만 뽑아줘' : '예: 여름 교복으로, 흉터는 빼고';
        };
        range.addEventListener('change', () => { state.chat.range = range.value; showChat(); updateSummary(); });
        chatFields.append(countField, idField);
        chatOptions.append(field('읽을 범위', range), chatFields, chatInfo);
        const chatRow = sourceRow('최근 채팅', messages.length
            ? '프로필에 없는 모브나 방금 등장한 인물의 외형을 뽑을 때 켜세요. 아래 추가 요청에 누구인지 적으면 그 사람만 뽑습니다.'
            : '아직 읽을 메시지가 없습니다.', state.chat.use, messages.length > 0, on => { state.chat.use = on; showChat(); }, '', 'fa-comments');
        chatRow.classList.add('is-wrap');
        chatBox.append(chatRow, chatOptions);

        const search = el('input', 'ap-input'), other = el('select', 'ap-input'), tools = el('div', 'ap-book-tools');
        search.type = 'search';
        search.placeholder = '이름이나 내용으로 찾기';
        search.setAttribute('aria-label', '월드인포 항목 찾기');
        other.setAttribute('aria-label', '다른 월드인포 열기');
        search.value = state.query;
        search.addEventListener('input', () => { state.query = search.value; renderBooks(); });
        other.add(new Option('다른 월드인포 열기…', ''));
        for (const name of allBooks.filter(book => !state.books.has(book))) other.add(new Option(name, name));
        other.addEventListener('change', async () => {
            const name = other.value;
            await openBook(name);
            other.querySelector('option:checked')?.remove();
            other.value = '';
        });
        tools.append(search, other);

        const kind = el('select', 'ap-input'), work = el('input', 'ap-input');
        for (const [value, label] of [['auto', 'AI가 판단'], ['fandom', '원작이 있는 캐릭터 (2차)'], ['original', '창작 캐릭터 (1차)']]) kind.add(new Option(label, value));
        kind.value = state.kind;
        work.value = state.work;
        work.placeholder = '예: One Piece';
        const workField = field('작품 이름', work), origin = el('div', 'ap-field-grid');
        workField.hidden = state.kind !== 'fandom';
        kind.addEventListener('change', () => { state.kind = kind.value; workField.hidden = kind.value !== 'fandom'; });
        work.addEventListener('input', () => { state.work = work.value; });
        origin.append(field('캐릭터 종류', kind), workField);

        const profileSelect = el('select', 'ap-input'), tokens = el('input', 'ap-input'), ai = el('div', 'ap-field-grid');
        connection.fill(profileSelect);
        profileSelect.addEventListener('change', () => connection.setProfile(profileSelect.value));
        Object.assign(tokens, { type: 'number', min: 256, max: 32000, step: 1, value: connection.tokens() });
        tokens.addEventListener('change', () => { connection.setTokens(Math.trunc(Number(tokens.value))); tokens.value = connection.tokens(); });
        ai.append(field('연결 프로필', profileSelect), field('최대 토큰', tokens, '생각하는 모델은 넉넉하게'));
        const aiBox = el('details', 'ap-plain-details'), aiTitle = el('summary');
        const showConnection = () => { aiTitle.textContent = `AI 연결 · ${profileSelect.selectedOptions[0]?.text ?? ''} · ${tokens.value} 토큰`; };
        profileSelect.addEventListener('change', showConnection);
        tokens.addEventListener('change', showConnection);
        showConnection();
        aiBox.open = state.aiOpen;
        aiBox.addEventListener('toggle', () => { state.aiOpen = aiBox.open; });
        aiBox.append(aiTitle, ai);

        const note = textarea(state.note, 2);
        note.addEventListener('input', () => { state.note = note.value; });
        showChat();
        renderSources();
        const section = (title, ...nodes) => {
            const box = el('div', 'ap-tagger-section');
            box.append(...(title ? [el('div', 'ap-section-title', title)] : []), ...nodes);
            return box;
        };
        stage.replaceChildren(error, section('읽을 자료', sources), section('월드인포', tools, bookList), section('', origin, field('추가 요청 (선택)', note)), section('', aiBox));
        renderBooks();
        updateSummary();
    }

    async function extract() {
        const job = ++state.job;
        error.textContent = '';
        summary.hidden = run.hidden = true;
        const wait = el('p', 'ap-activity', 'AI가 고른 내용을 읽고 있습니다…');
        wait.setAttribute('role', 'status');
        stage.replaceChildren(wait, button('그만두기', '', showChoose));
        try {
            const reply = await request(buildTaggingMessages({
                template: getTemplate(), kind: state.kind, work: state.work.trim(), note: state.note.trim(),
                profile: state.useProfile && profile ? { name: owner, text: profile } : null, personas: usedPersonas(), chat: readChat(), entries: [...state.picked.values()],
            })).catch(cause => { throw new Error(requestErrorText(cause)); });
            if (job === state.job) showResults(parseCharacterTags(reply));
        } catch (cause) {
            if (job !== state.job) return;
            // 최대 토큰이나 연결을 고쳐야 할 때가 많아 접어 둔 칸을 펼쳐 둔다.
            state.aiOpen = true;
            showChoose();
            error.textContent = cause?.message || 'AI 요청에 실패했습니다.';
            error.scrollIntoView({ block: 'center' });
        }
    }

    function showResults(people) {
        const rows = people.map(person => {
            const same = el('p', 'ap-help', '같은 이름이 이미 있습니다. 넣으면 외형과 의상이 이 내용으로 바뀝니다.');
            const box = el('div', 'ap-reroll-item'), head = el('label'), use = checkbox(true);
            const name = el('input', 'ap-input'), prompt = textarea(person.prompt, 4), clothing = textarea(person.clothing, 2);
            name.value = person.name;
            const checkName = () => {
                const key = name.value.trim().toLocaleLowerCase();
                same.hidden = !key || !existing().some(item => item.name?.trim().toLocaleLowerCase() === key);
            };
            name.addEventListener('input', checkName);
            checkName();
            head.append(use, el('span', '', person.name));
            box.append(head, el('div', 'ap-stack'));
            box.lastChild.append(field('이름', name), field('외형 태그', prompt), field('기본 의상', clothing), same);
            return { box, name, prompt, read: () => use.checked && { name: name.value.trim(), prompt: prompt.value.trim(), clothing: clothing.value.trim() } };
        });
        const NEW = '+new', folder = el('select', 'ap-input'), folderName = el('input', 'ap-input');
        folder.add(new Option('폴더에 안 넣음', ''));
        for (const item of folders()) folder.add(new Option(item.name, item.id));
        folder.add(new Option('+ 새 폴더', NEW));
        folder.value = state.folder;
        Object.assign(folderName, { value: state.folderName, maxLength: 40, placeholder: '예: 1학년 3반' });
        const nameField = field('새 폴더 이름', folderName), folderFields = el('div', 'ap-field-grid');
        nameField.hidden = folder.value !== NEW;
        folder.addEventListener('change', () => { state.folder = folder.value; nameField.hidden = folder.value !== NEW; if (!nameField.hidden) folderName.focus(); });
        folderName.addEventListener('input', () => { state.folderName = folderName.value; });
        folderFields.append(field('넣을 폴더', folder), nameField);
        const actions = el('div', 'ap-button-row'), save = button('고른 캐릭터 넣기', 'ap-primary', () => {
            const picked = rows.map(row => ({ row, person: row.read() })).filter(item => item.person), chosen = picked.map(item => item.person);
            const keys = chosen.map(person => person.name.toLocaleLowerCase());
            const bad = picked.find(({ person }) => !person.name || !person.prompt) ?? picked.find((item, index) => keys.indexOf(keys[index]) !== index);
            error.textContent = !picked.length ? '넣을 캐릭터를 골라 주세요.' : !bad ? ''
                : !bad.person.name ? '이름을 적어 주세요. 안 넣을 사람은 체크를 풀어 주세요.'
                    : !bad.person.prompt ? `‘${bad.person.name}’의 외형 태그를 적어 주세요. 안 넣을 사람은 체크를 풀어 주세요.`
                        : `‘${bad.person.name}’ 이름이 겹칩니다. 서로 다르게 고쳐 주세요.`;
            if (error.textContent) { (bad?.person.name && !bad.person.prompt ? bad.row.prompt : bad?.row.name)?.focus(); return; }
            const making = folder.value === NEW, newName = folderName.value.trim();
            if (making && !newName) { error.textContent = '새 폴더 이름을 적어 주세요.'; folderName.focus(); return; }
            onSave(chosen, making ? { name: newName } : { id: folder.value });
        });
        save.prepend(icon('fa-check'));
        actions.append(save, button('다시 뽑기', '', () => void extract()), button('처음으로', '', showChoose));
        stage.replaceChildren(el('p', 'ap-help', `${people.length}명을 찾았습니다. 고칠 부분을 고친 뒤 넣으세요.`),
            ...(people.cut ? [el('p', 'ap-help is-error', 'AI 답변이 중간에 끊겼습니다. 빠진 사람이나 태그가 있을 수 있으니 최대 토큰을 늘려 다시 뽑아 주세요.')] : []), ...rows.map(row => row.box), folderFields, error, actions);
    }

    showChoose();
    return { root, summary, run, ready: Promise.all(books.map(openBook)), cancel: () => { state.job++; } };
}
