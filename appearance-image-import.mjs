import { el, icon, dialogTitle } from './style-ui.mjs';
import { field, checkbox, textarea, button } from './character-tagger.mjs';

// NovelAI 원본 그림의 프롬프트를 태그로 나눠 외형과 의상만 골라 담는다.

/** 쉼표로 나누되 1.2::a, b:: 나 {a, b} 처럼 묶인 강조는 한 덩어리로 둔다. */
export function splitTags(text) {
    const tags = [];
    let depth = 0, weighted = false, start = 0;
    const source = String(text || '');
    for (let i = 0; i < source.length; i++) {
        const char = source[i];
        if (source.startsWith('::', i)) {
            weighted = /(?:^|[\s,{[(])-?(?:\d+\.?\d*|\.\d+)$/.test(source.slice(start, i));
            i++;
        } else if ('{[('.includes(char)) depth++;
        else if ('}])'.includes(char)) depth = Math.max(0, depth - 1);
        else if ((char === ',' && !depth && !weighted) || char === '\n') {
            tags.push(source.slice(start, i));
            start = i + 1; depth = 0; weighted = false;
        }
    }
    tags.push(source.slice(start));
    return [...new Set(tags.map(tag => tag.trim()).filter(Boolean))];
}

const CLOTHES = /\b(?:\w*(?:shirt|coat|suit|dress|wear|clothes|skirt|jacket|boots?|shoes?|socks?|hat|cap|gloves?|necklace|earrings?|robe|armor|uniform|belt|scarf|shorts|glasses|eyewear)|sweater|hoodie|blouse|vest|pants|jeans|trousers|leggings|pantyhose|thighhighs|sneakers|sandals|heels|loafers|footwear|helmet|beret|hood|cape|cloak|kimono|hanbok|yukata|serafuku|neckerchief|necktie|bowtie|ribbon|choker|collar|sleeves?|sleeveless|cardigan|apron|bikini|bra|panties|lingerie|jewelry|bracelet|ring|hairband|hairclip|hair (?:ornament|bow|ribbon|flower)|headband|mask|turtleneck|corset|garter\w*|buttons?|epaulettes|outfit|costume)\b/i;
const LOOKS = /\b(?:girl|boy|other|\w*hair|eyes?|pupils|bangs|ponytail|twintails|braid\w*|bun|ahoge|sidelocks|bob cut|skin|breasts|chest|muscular|abs|slender|slim|petite|curvy|plump|tall|short stature|mature|aged|old|young|shoulders|eyebrows?|eyelashes|beard|mustache|stubble|facial hair|jaw\w*|nose|lips|freckles|mole|scar|tattoo|ears|horns?|tail|wings|fangs?|halo|elf|demon|angel|vampire|heterochromia)\b/i;
const MOMENT = /^(?:source#|target#|mutual#)|\b(?:sitting|standing|lying|kneeling|walking|running|leaning|holding|reaching|hugging|kissing|sleeping|eating|drinking|crying|tears|looking|facing|smile|smiling|grin|smirk|laughing|blush|frown|angry|sad|surprised|embarrassed|happy|expression|(?:open|closed) (?:mouth|eyes)|parted lips|one eye closed|from (?:above|below|behind|side)|close-up|portrait|upper body|full body|cowboy shot|profile|sweat|wet|solo|focus|pov|background|night|day|indoors|outdoors|hand on|hands? (?:in|up)|arms? (?:up|behind|around)|crossed)\b/i;

/** 처음 분류. 전체 프롬프트에는 화풍·배경이 섞여 있어 외형으로 보이는 것만 담는다. */
export function guessTag(tag, whole) {
    if (MOMENT.test(tag)) return 'drop';
    if (CLOTHES.test(tag)) return 'clothing';
    return whole && !LOOKS.test(tag) ? 'drop' : 'prompt';
}

const KINDS = { prompt: '외형', clothing: '의상', drop: '빼기' };
const ORDER = Object.keys(KINDS);

function tagButton(item) {
    const node = el('button', 'ap-tag-pick');
    node.type = 'button';
    const show = () => {
        node.dataset.kind = item.kind;
        node.replaceChildren(el('small', '', KINDS[item.kind]), el('span', '', item.tag));
    };
    node.addEventListener('click', () => { item.kind = ORDER[(ORDER.indexOf(item.kind) + 1) % ORDER.length]; show(); });
    show();
    return node;
}

/** people은 [{ prompt, uc }]. 캐릭터 칸이 없는 그림은 전체 프롬프트 하나를 whole로 넘긴다. */
export function createAppearanceImportDialog({ owner, fileName, people, whole, existing, onSave }) {
    const root = el('div', 'ap-root ap-dialog ap-appearance-import'), stage = el('div', 'ap-stack');
    const error = el('p', 'ap-help is-error');
    error.setAttribute('role', 'alert');
    const rows = people.map((person, index) => {
        const title = whole ? '전체 프롬프트' : `캐릭터 ${index + 1}`;
        const box = el('div', 'ap-reroll-item'), head = el('label'), use = checkbox(true), body = el('div', 'ap-stack');
        const name = el('input', 'ap-input'), uc = textarea(person.uc, 2), same = el('p', 'ap-help'), tags = el('div', 'ap-tag-picks');
        const items = splitTags(person.prompt).map(tag => tag.replace(/^1(girl|boy|other)$/i, '$1')).map(tag => ({ tag, kind: guessTag(tag, whole) }));
        name.placeholder = 'AI가 부를 이름';
        same.hidden = true;
        name.addEventListener('input', () => {
            const key = name.value.trim().toLocaleLowerCase();
            same.hidden = !key || !existing.some(item => item.name?.trim().toLocaleLowerCase() === key);
        });
        same.textContent = '같은 이름이 이미 있습니다. 넣으면 외형과 의상이 이 내용으로 바뀝니다.';
        head.append(use, el('span', '', title));
        tags.append(...items.map(tagButton));
        body.append(field('이름', name), same, tags, field('제외할 태그 (UC)', uc));
        box.append(head, body);
        const pick = kind => items.filter(item => item.kind === kind).map(item => item.tag).join(', ');
        return { box, name, read: () => use.checked && { name: name.value.trim(), prompt: pick('prompt'), clothing: pick('clothing'), ...(uc.value.trim() && { uc: uc.value.trim() }) } };
    });
    const save = button('외형 목록에 넣기', 'ap-primary', () => {
        const chosen = rows.map(row => ({ row, person: row.read() })).filter(item => item.person);
        const bad = chosen.find(({ person }) => !person.name || !person.prompt);
        const names = new Set(chosen.map(({ person }) => person.name.toLocaleLowerCase()));
        error.textContent = !chosen.length ? '넣을 캐릭터를 골라 주세요.'
            : bad ? (bad.person.name ? `‘${bad.person.name}’의 외형 태그를 하나 이상 골라 주세요.` : '이름을 적어 주세요.')
                : names.size < chosen.length ? '이름이 서로 달라야 합니다.' : '';
        if (error.textContent) { bad?.row.name.focus(); return; }
        onSave(chosen.map(item => item.person));
    });
    save.prepend(icon('fa-check'));
    stage.append(
        el('p', 'ap-help', `${fileName} · ${whole ? '캐릭터 칸이 없는 그림이라 전체 프롬프트에서 골랐습니다.' : `캐릭터 ${people.length}명을 찾았습니다.`}`),
        el('p', 'ap-help', '태그를 누르면 외형 → 의상 → 빼기 순서로 바뀝니다. 자세·표정·배경은 빼 두는 것이 좋습니다.'),
        ...rows.map(row => row.box), error, save,
    );
    root.append(dialogTitle(`${owner} · 그림에서 외형 가져오기`), stage);
    return root;
}
