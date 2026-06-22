const CANVAS_WIDTH = 960;
const CANVAS_HEIGHT = 12000;

// 이전 버전 캔버스 크기 (자동저장/불러오기 데이터 마이그레이션 기준점)
const LEGACY_CANVAS_WIDTH = 2000;
const LEGACY_CANVAS_HEIGHT = 25000;

const canvas = document.getElementById("pageCanvas");
const cutTitle = document.getElementById("cutTitle");
const dialogueInput = document.getElementById("dialogueInput");
const narrationInput = document.getElementById("narrationInput");
const memoInput = document.getElementById("memoInput");
const pageInfo = document.getElementById("pageInfo");
const pageList = document.getElementById("pageList");
const projectTitleInput = document.getElementById("projectTitle");

const STORAGE_KEY = "goodpa_name_tool_autosave";
const RECENT_PROJECTS_KEY = "goodpa_recent_projects";

/* =========================
   저장소 (IndexedDB)
   - 웹툰 캔버스(2000x25000)는 드로잉 데이터(toDataURL)가 페이지당 1MB 이상이라
     localStorage(보통 5~10MB 한도)로는 페이지 몇 장만 돼도 용량 초과가 남.
   - IndexedDB는 한도가 훨씬 크고(브라우저별로 다르지만 보통 수백MB~) 비동기라
     큰 데이터 저장에 적합. 기존 localStorage 호출부를 아래 idbGet/idbSet으로 교체.
========================= */

const IDB_NAME = "goodpa_contimaker_db";
const IDB_STORE = "kv";
let idbInstance = null;

function openIDB() {
    if (idbInstance) return Promise.resolve(idbInstance);

    return new Promise((resolve, reject) => {
        const req = indexedDB.open(IDB_NAME, 1);

        req.onupgradeneeded = () => {
            const db = req.result;
            if (!db.objectStoreNames.contains(IDB_STORE)) {
                db.createObjectStore(IDB_STORE);
            }
        };

        req.onsuccess = () => {
            idbInstance = req.result;
            resolve(idbInstance);
        };

        req.onerror = () => reject(req.error);
    });
}

async function idbSet(key, value) {
    try {
        const db = await openIDB();
        return await new Promise((resolve, reject) => {
            const tx = db.transaction(IDB_STORE, "readwrite");
            tx.objectStore(IDB_STORE).put(value, key);
            tx.oncomplete = () => resolve(true);
            tx.onerror = () => reject(tx.error);
        });
    } catch (err) {
        console.error("저장 실패:", key, err);
        return false;
    }
}

async function idbGet(key) {
    try {
        const db = await openIDB();
        return await new Promise((resolve, reject) => {
            const tx = db.transaction(IDB_STORE, "readonly");
            const req = tx.objectStore(IDB_STORE).get(key);
            req.onsuccess = () => resolve(req.result === undefined ? null : req.result);
            req.onerror = () => reject(req.error);
        });
    } catch (err) {
        console.error("불러오기 실패:", key, err);
        return null;
    }
}

let projectTitle = "제목";
let projectMemo = "";
let projectId = generateProjectId(); // 프로젝트 고유 ID (제목 변경해도 유지)

function generateProjectId() {
    return `proj_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
}
function createEmptyPage() {
    return { cuts: [], drawing: "", drawingLayers: [], characterTags: [] };
}

let pages = [createEmptyPage()];
let currentPageIndex = 0;
let cuts = pages[currentPageIndex].cuts;

let selectedCut = null;
let selectedBubble = null;
let selectedNarration = null;
let selectedMemo = null;

let history = [];
let redoHistory = [];
let clipboard = null;
let bubbleClipboard = null;
let memoClipboard = null;
let isRestoring = false;
let nextLayerValue = 1;
let hasUnsavedChanges = false;

// 단일 메인 SVG — 컷 polygon, 말풍선, 나레이션, 메모 전부 여기에
let mainSvg = null;
// 말풍선/나레이션/메모 전용 그룹 (컷 그룹들 위에 쌓임)
let contentGroup = null;

function getOrCreateMainSvg() {
    if (mainSvg && mainSvg.isConnected) return mainSvg;
    mainSvg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    mainSvg.id = "mainCutSvg";
    mainSvg.setAttribute("viewBox", `0 0 ${CANVAS_WIDTH} ${CANVAS_HEIGHT}`);
    mainSvg.setAttribute("preserveAspectRatio", "none");
    Object.assign(mainSvg.style, {
        position: "absolute",
        top: "0", left: "0",
        width: `${CANVAS_WIDTH}px`,
        height: `${CANVAS_HEIGHT}px`,
        overflow: "visible",
        pointerEvents: "none"
    });
    contentGroup = document.createElementNS("http://www.w3.org/2000/svg", "g");
    contentGroup.id = "contentGroup";
    mainSvg.appendChild(contentGroup);
    canvas.appendChild(mainSvg);
    return mainSvg;
}

// 하위 호환용 — 기존 overlaySvg 참조가 남아있을 경우를 위해
function getOrCreateOverlaySvg() { return getOrCreateMainSvg(); }
let overlaySvg = null; // 사용 안 함, 오류 방지용

let drawingCanvas; // 하위 호환용 (단일 캔버스 참조, 내부적으로는 활성 레이어 캔버스를 가리킴)
let drawingCtx;   // 하위 호환용
let drawingMode = "select";
let isDrawing = false;
let lastX = 0;
let lastY = 0;
let drawingHistory = [];
let drawingRedoHistory = [];
let penSizeValue = 5;
let eraserSizeValue = 20;
let eraserCursor;

// 레이어 시스템
let drawingLayers = []; // [{ id, name, canvas, ctx, opacity, visible }]
let activeLayerIndex = 0;
let nextDrawingLayerId = 1;

function getActiveLayer() {
    return drawingLayers[activeLayerIndex] || null;
}
function getActiveDrawingCanvas() {
    const layer = getActiveLayer();
    return layer ? layer.canvas : null;
}
function getActiveDrawingCtx() {
    const layer = getActiveLayer();
    return layer ? layer.ctx : null;
}

let snapEnabled = true;
const SNAP_DISTANCE = 14;
const GUIDE_X = [33, 96, 864, 927];
const GUIDE_Y = [33, 96, 11904, 11967];
let cutStrokeWidth = 3;
let dialogueStrokeWidth = 2;
let bubbleFontSize = 20;
let narrationFontSize = 20;
let bubbleFontFamily = "dotum";
let narrationFontFamily = "batang";
let memoFontSize = 21;
let showCutNumbers = false;
let showGuides = true;
let bindingDirection = "ltr";

let pageViewMode = "single";
let draggedPageIndex = null;
let contextPageIndex = null;
let contextCutPoint = null;
let bookPreviewPageIndex = 0;

/* 등장인물 (프로젝트 전역 목록) + 캔버스 위 이름표(페이지별 배치) */
let characters = [];
let selectedCharacterTag = null;
let nextCharacterId = 1;
let nextTagId = 1;

function on(id, event, handler) {
    const el = document.getElementById(id);
    if (el) el.addEventListener(event, handler);
}

function getSafeProjectTitle() {
    return (projectTitle || "무제_콘티")
        .replace(/[\\/:*?"<>|]/g, "_")
        .trim() || "무제_콘티";
}

function getProjectStorageKey() {
    return `goodpa_project_${projectId}`;
}

function getSaveWrap() {
    return document.getElementById("saveStatusWrap");
}

function markDirty() {
    hasUnsavedChanges = true;
    const wrap = getSaveWrap();
    if (wrap) {
        wrap.classList.add("dirty");
        wrap.classList.remove("saved");
    }
}

function markAutoSaved() {
    hasUnsavedChanges = false;
    const wrap = getSaveWrap();
    if (!wrap) return;
    wrap.classList.remove("dirty", "saved");
}

function markSaved() {
    hasUnsavedChanges = false;
    const wrap = getSaveWrap();
    if (!wrap) return;
    wrap.classList.remove("dirty");
    wrap.classList.add("saved");
}

function getTextFontFamily(fontKey) {
    return fontKey === "batang"
        ? `"Noto Serif KR", "Nanum Myeongjo", "Batang", "바탕", serif`
        : `"Malgun Gothic", "맑은 고딕", "Noto Sans KR", "Apple SD Gothic Neo", sans-serif`;
}

function clamp(value, min, max) {
    return Math.max(min, Math.min(max, value));
}

/* =========================
   캔버스 크기 마이그레이션
   - 과거에 더 큰(또는 다른 비율의) 캔버스 기준으로 저장된 프로젝트를 열 때,
     모든 좌표와 드로잉 이미지를 현재 CANVAS_WIDTH/HEIGHT 비율로 변환한다.
========================= */

function migrateProjectDataToCurrentCanvas(data) {
    const savedWidth = Number(data.canvasWidth) || LEGACY_CANVAS_WIDTH;
    const savedHeight = Number(data.canvasHeight) || LEGACY_CANVAS_HEIGHT;

    if (savedWidth === CANVAS_WIDTH && savedHeight === CANVAS_HEIGHT) {
        return data; // 이미 현재 캔버스 크기 기준이면 변환 불필요
    }

    const scaleX = CANVAS_WIDTH / savedWidth;
    const scaleY = CANVAS_HEIGHT / savedHeight;
    // 폭/높이 비율이 같다는 전제(1:12.5 유지)이므로 보통 scaleX === scaleY.
    // 혹시 다르더라도 각 축은 자기 축 비율로 맞춘다.

    const scalePoint = (p) => ({ x: p.x * scaleX, y: p.y * scaleY });

    const migrated = { ...data };

    migrated.cutStrokeWidth = data.cutStrokeWidth ? data.cutStrokeWidth * scaleX : data.cutStrokeWidth;
    migrated.dialogueStrokeWidth = data.dialogueStrokeWidth ? data.dialogueStrokeWidth * scaleX : data.dialogueStrokeWidth;
    migrated.bubbleFontSize = data.bubbleFontSize ? data.bubbleFontSize * scaleX : data.bubbleFontSize;
    migrated.narrationFontSize = data.narrationFontSize ? data.narrationFontSize * scaleX : data.narrationFontSize;
    migrated.memoFontSize = data.memoFontSize ? data.memoFontSize * scaleX : data.memoFontSize;

    migrated.pages = (data.pages || []).map(page => ({
        ...page,
        cuts: (page.cuts || []).map(cut => ({
            ...cut,
            points: (cut.points || []).map(scalePoint),
            memoX: (cut.memoX === null || cut.memoX === undefined) ? cut.memoX : cut.memoX * scaleX,
            memoY: (cut.memoY === null || cut.memoY === undefined) ? cut.memoY : cut.memoY * scaleY,
            bubbles: (cut.bubbles || []).map(b => ({
                ...b,
                x: b.x * scaleX,
                y: b.y * scaleY,
                rx: (b.rx || 0) * scaleX,
                ry: (b.ry || 0) * scaleY
            })),
            narrations: (cut.narrations || []).map(n => ({
                ...n,
                x: n.x * scaleX,
                y: n.y * scaleY,
                w: (n.w || 0) * scaleX,
                h: (n.h || 0) * scaleY
            })),
            memos: (cut.memos || []).map(m => ({
                ...m,
                x: m.x * scaleX,
                y: m.y * scaleY
            }))
        })),
        characterTags: (page.characterTags || []).map(tag => ({
            ...tag,
            x: tag.x * scaleX,
            y: tag.y * scaleY
        }))
        // page.drawing(래스터 이미지)은 비동기 리사이즈가 필요해 별도 처리(resizeDrawingDataUrl)
    }));

    migrated.canvasWidth = CANVAS_WIDTH;
    migrated.canvasHeight = CANVAS_HEIGHT;

    return migrated;
}

function resizeDrawingDataUrl(dataUrl) {
    return new Promise(resolve => {
        if (!dataUrl) {
            resolve(dataUrl);
            return;
        }

        const img = new Image();

        img.onload = () => {
            const resizedCanvas = document.createElement("canvas");
            resizedCanvas.width = CANVAS_WIDTH;
            resizedCanvas.height = CANVAS_HEIGHT;

            const ctx = resizedCanvas.getContext("2d");
            ctx.drawImage(img, 0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);

            resolve(resizedCanvas.toDataURL());
        };

        img.onerror = () => resolve(dataUrl); // 실패하면 원본 그대로 둠(데이터 손실 방지)
        img.src = dataUrl;
    });
}

async function migrateDrawingsToCurrentCanvas(pages, savedWidth, savedHeight) {
    if (savedWidth === CANVAS_WIDTH && savedHeight === CANVAS_HEIGHT) return pages;

    for (const page of pages) {
        // 레거시 단일 drawing 필드 리사이즈
        if (page.drawing) {
            page.drawing = await resizeDrawingDataUrl(page.drawing);
        }
        // 레이어 배열의 각 dataUrl 리사이즈
        if (page.drawingLayers && page.drawingLayers.length > 0) {
            for (const layer of page.drawingLayers) {
                if (layer.dataUrl) {
                    layer.dataUrl = await resizeDrawingDataUrl(layer.dataUrl);
                }
            }
        }
    }

    return pages;
}

/* =========================
   프로젝트 / 저장
========================= */

function serializePage(page) {
    return {
        drawing: "",
        drawingLayers: (page.drawingLayers || []).map(l => ({
            id: l.id,
            name: l.name,
            dataUrl: l.canvas ? l.canvas.toDataURL() : (l.dataUrl || ""),
            opacity: l.opacity,
            visible: l.visible
        })),
        cuts: (page.cuts || []).map(cut => ({
            points: (cut.points || []).map(p => ({ x: p.x, y: p.y })),
            openCut: !!cut.openCut,
            freeContainer: !!cut.freeContainer,
            memo: "",
            memos: getCutMemos(cut).map(m => ({ ...m })),
            bubbles: (cut.bubbles || []).map(b => ({ ...b })),
            narrations: (cut.narrations || []).map(n => ({ ...n }))
        })),
        characterTags: (page.characterTags || []).map(tag => ({ ...tag }))
    };
}

function getCutMemos(cut) {
    if (cut.memos && (cut.memos.length > 0 || !cut.memo || !cut.memo.trim())) {
        return cut.memos;
    }

    if (cut.memo && cut.memo.trim()) {
        const bounds = getBounds(cut.points);
        cut.memos = [{
            x: cut.memoX === null || cut.memoX === undefined ? bounds.minX + 20 : cut.memoX,
            y: cut.memoY === null || cut.memoY === undefined ? bounds.minY + 54 : cut.memoY,
            text: cut.memo
        }];
    } else {
        cut.memos = [];
    }

    cut.memo = "";
    cut.memoX = null;
    cut.memoY = null;
    return cut.memos;
}

function ensureLayer(item) {
    if (!item) return 0;

    if (item.layer === null || item.layer === undefined) {
        item.layer = nextLayerValue++;
    }

    return item.layer;
}

function normalizeCutLayers(cut) {
    [
        ...(cut.bubbles || []),
        ...(cut.narrations || []),
        ...getCutMemos(cut)
    ].forEach(ensureLayer);
}

function getSelectedLayerItem() {
    return selectedBubble || selectedNarration || selectedMemo;
}

function updateLayerButtons() {
    const hasLayerItem = !!getSelectedLayerItem();

    ["bringToFrontBtn"].forEach(id => {
        const btn = document.getElementById(id);
        if (btn) btn.disabled = !hasLayerItem;
    });
}

let activeInlineEditor = null;
let lastInlineEditTarget = null;
let lastInlineEditTime = 0;

function closeInlineEditor() {
    if (!activeInlineEditor) return;

    activeInlineEditor.remove();
    activeInlineEditor = null;
}

document.addEventListener("pointerdown", (e) => {
    if (!activeInlineEditor) return;
    if (e.target === activeInlineEditor || activeInlineEditor.contains(e.target)) return;

    closeInlineEditor();
}, true);

function shouldOpenInlineEditor(item) {
    const now = Date.now();
    const isDoublePress = lastInlineEditTarget === item && now - lastInlineEditTime < 420;

    lastInlineEditTarget = item;
    lastInlineEditTime = now;

    return isDoublePress;
}

function tryOpenInlineEditorFromPointer(e, cut, type, item) {
    if (!shouldOpenInlineEditor(item)) return false;

    e.preventDefault();
    e.stopPropagation();
    openInlineEditor(cut, type, item);
    return true;
}

function openInlineEditor(cut, type, item) {
    if (!cut || !item) return;

    closeInlineEditor();
    saveHistory();

    if (type === "bubble") {
        selectCut(cut, item, null, null);
    } else if (type === "narration") {
        selectCut(cut, null, item, null);
    } else if (type === "memo") {
        selectCut(cut, null, null, item);
    }

    const editor = document.createElement("textarea");
    editor.className = `inlineTextEditor inlineTextEditor-${type}`;
    editor.value = item.text || "";
    editor.spellcheck = false;

    let bounds;
    if (type === "bubble") {
        const lines = (item.text || "").split("\n");
        const longestLine = Math.max(1, ...lines.map(line => line.length));
        const width = Math.max(90, Math.min(item.rx * 2, longestLine * 12 + 28));
        const height = Math.max(38, Math.min(item.ry * 2, lines.length * 22 + 18));

        bounds = {
            left: item.x - width / 2,
            top: item.y - height / 2,
            width,
            height
        };
    } else if (type === "narration") {
        bounds = {
            left: item.x,
            top: item.y,
            width: item.w,
            height: item.h
        };
    } else {
        const memoBounds = getMemoBounds(item.text || "메모");
        bounds = {
            left: item.x - 8,
            top: item.y - 20,
            width: memoBounds.width,
            height: memoBounds.height
        };
    }

    const editorWidth = Math.max(80, bounds.width);
    const editorHeight = Math.max(38, bounds.height);

    editor.style.left = `${Math.max(4, Math.min(CANVAS_WIDTH - editorWidth - 4, bounds.left))}px`;
    editor.style.top = `${Math.max(4, Math.min(CANVAS_HEIGHT - editorHeight - 4, bounds.top))}px`;
    editor.style.width = `${editorWidth}px`;
    editor.style.height = `${editorHeight}px`;

    editor.addEventListener("pointerdown", (e) => {
        e.stopPropagation();
    });

    editor.addEventListener("keydown", (e) => {
        if (e.key === "Escape") {
            e.preventDefault();
            closeInlineEditor();
        }
    });

    editor.addEventListener("input", () => {
        if (type === "bubble") {
            item.text = autoWrapText(editor.value, 10);
            const lines = item.text.split("\n");
            const longestLine = Math.max(...lines.map(line => line.length));
            item.rx = Math.max(45, longestLine * 7);
            item.ry = Math.max(25, lines.length * 12 + 12);
        } else if (type === "narration") {
            item.text = editor.value;
            const lines = item.text.split("\n");
            const longestLine = Math.max(...lines.map(line => line.length));
            item.w = Math.max(90, longestLine * 16);
            item.h = Math.max(35, lines.length * 22 + 18);
        } else {
            item.text = editor.value;
        }

        updateCut(cut);
        updateSidePanel();
        updatePageInfo();
        autoSave();
    });

    editor.addEventListener("blur", closeInlineEditor);

    canvas.appendChild(editor);
    activeInlineEditor = editor;

    setTimeout(() => {
        editor.focus();
        editor.select();
    }, 0);
}

function bringSelectedToFront() {
    if (!selectedCut) return;

    const item = getSelectedLayerItem();
    if (!item) return;

    saveHistory();
    normalizeCutLayers(selectedCut);

    const items = [
        ...(selectedCut.bubbles || []),
        ...(selectedCut.narrations || []),
        ...getCutMemos(selectedCut)
    ];

    const topLayer = Math.max(0, ...items.filter(other => other !== item).map(ensureLayer));
    item.layer = topLayer + 1;
    nextLayerValue = Math.max(nextLayerValue, item.layer + 1);

    updateAll();
    updateSidePanel();
    autoSave();
}

function syncCutSettingInputs() {
    const strokeInput = document.getElementById("cutStrokeWidthInput");
    const dialogueStrokeInput = document.getElementById("dialogueStrokeWidthInput");
    const bubbleFontInput = document.getElementById("bubbleFontSizeInput");
    const narrationFontInput = document.getElementById("narrationFontSizeInput");
    const bubbleFontFamilyInput = document.getElementById("bubbleFontFamilyInput");
    const narrationFontFamilyInput = document.getElementById("narrationFontFamilyInput");
    const memoFontInput = document.getElementById("memoFontSizeInput");
    const numberToggle = document.getElementById("showCutNumbersToggle");
    const guidesToggle = document.getElementById("showGuidesToggle");

    if (strokeInput) strokeInput.value = cutStrokeWidth;
    if (dialogueStrokeInput) dialogueStrokeInput.value = dialogueStrokeWidth;
    if (bubbleFontInput) bubbleFontInput.value = bubbleFontSize;
    if (narrationFontInput) narrationFontInput.value = narrationFontSize;
    if (bubbleFontFamilyInput) bubbleFontFamilyInput.checked = bubbleFontFamily === "batang";
    if (narrationFontFamilyInput) narrationFontFamilyInput.checked = narrationFontFamily === "batang";
    if (memoFontInput) memoFontInput.value = memoFontSize;
    if (numberToggle) numberToggle.checked = showCutNumbers;
    if (guidesToggle) guidesToggle.checked = showGuides;
}

function updateCutSettingsFromInputs(event) {
    const shouldNormalize = !event || event.type !== "input";
    const strokeInput = document.getElementById("cutStrokeWidthInput");
    const dialogueStrokeInput = document.getElementById("dialogueStrokeWidthInput");
    const bubbleFontInput = document.getElementById("bubbleFontSizeInput");
    const narrationFontInput = document.getElementById("narrationFontSizeInput");
    const bubbleFontFamilyInput = document.getElementById("bubbleFontFamilyInput");
    const narrationFontFamilyInput = document.getElementById("narrationFontFamilyInput");
    const memoFontInput = document.getElementById("memoFontSizeInput");
    const numberToggle = document.getElementById("showCutNumbersToggle");
    const guidesToggle = document.getElementById("showGuidesToggle");

    const readNumberSetting = (input, currentValue, min, max, fallback) => {
        if (!input) return currentValue;

        const rawValue = input.value.trim();
        const value = Number(rawValue);

        if (rawValue === "" || !Number.isFinite(value)) {
            if (shouldNormalize) input.value = currentValue || fallback;
            return currentValue;
        }

        if (!shouldNormalize && (value < min || value > max)) {
            return currentValue;
        }

        const normalizedValue = Math.max(min, Math.min(max, value));
        if (shouldNormalize) input.value = normalizedValue;
        return normalizedValue;
    };

    cutStrokeWidth = readNumberSetting(strokeInput, cutStrokeWidth, 1, 40, 6);
    dialogueStrokeWidth = readNumberSetting(dialogueStrokeInput, dialogueStrokeWidth, 1, 20, 4);
    bubbleFontSize = readNumberSetting(bubbleFontInput, bubbleFontSize, 8, 120, 42);
    narrationFontSize = readNumberSetting(narrationFontInput, narrationFontSize, 8, 120, 42);

    if (bubbleFontFamilyInput) {
        bubbleFontFamily = bubbleFontFamilyInput.checked ? "batang" : "dotum";
    }

    if (narrationFontFamilyInput) {
        narrationFontFamily = narrationFontFamilyInput.checked ? "batang" : "dotum";
    }

    memoFontSize = readNumberSetting(memoFontInput, memoFontSize, 8, 120, 44);

    if (numberToggle) showCutNumbers = numberToggle.checked;
    if (guidesToggle) showGuides = guidesToggle.checked;

    setupPageGuide();
    updateAll();
    autoSave();
}

function appendLayeredElements(cut) {
    // 개별 컷 호출 시에는 아무것도 안 함 — rebuildOverlay에서 전체를 한번에 처리
    // (updateCut에서 호출되므로 updateCut 후 rebuildOverlay를 따로 호출)
}

function rebuildOverlay() {
    getOrCreateMainSvg();
    if (!contentGroup) return;

    // isolation:isolate — 블렌딩이 contentGroup 안에서만 일어나도록
    contentGroup.style.isolation = "isolate";

    while (contentGroup.firstChild) contentGroup.removeChild(contentGroup.firstChild);

    // 모든 컷의 콘텐츠를 layer 값 기준으로 정렬해 contentGroup에 순서대로 append
    const allGroups = [];

    cuts.forEach(cut => {
        (cut.bubbleElements || []).forEach(el => {
            const layer = ensureLayer(el.data);
            const effectiveLayer = el.data.overlap ? 1e9 + layer : layer;
            allGroups.push({ layer: effectiveLayer, nodes: [el.ellipse, el.text, el.resize], isOverlap: !!el.data.overlap });
        });

        (cut.narrationElements || []).forEach(el => {
            allGroups.push({ layer: ensureLayer(el.data), nodes: [el.rect, el.text, el.resize], isOverlap: false });
        });

        (cut.memoTextElements || []).forEach(el => {
            allGroups.push({ layer: ensureLayer(el.data), nodes: [el.rect, el.text], isOverlap: false });
        });
    });

    allGroups.sort((a, b) => a.layer - b.layer).forEach(group => {
        group.nodes.forEach(node => {
            if (node) contentGroup.appendChild(node);
        });
    });
}


function getSerializableProject() {
    saveCurrentPage();

    const memoPanelInput =
        document.getElementById("memoPanelInput");

    if (memoPanelInput) {
        projectMemo = memoPanelInput.value;
    }

    return {
        canvasWidth: CANVAS_WIDTH,
        canvasHeight: CANVAS_HEIGHT,
        projectId,
        projectTitle,
        pageViewMode,
        currentPageIndex,
        projectMemo,
        cutStrokeWidth,
        dialogueStrokeWidth,
        bubbleFontSize,
        narrationFontSize,
        bubbleFontFamily,
        narrationFontFamily,
        memoFontSize,
        showCutNumbers,
        showGuides,
        bindingDirection,
        characters: characters.map(c => ({ ...c })),
        pages: pages.map(serializePage)
    };
}

const AUTO_SAVE_INTERVAL_MS = 30 * 60 * 1000; // 30분
let lastAutoSaveTime = 0;
let autoSaveScheduled = false;

async function autoSave(force = false) {
    const now = Date.now();

    // 강제 저장이거나 30분이 지났으면 바로 실행
    if (force || now - lastAutoSaveTime >= AUTO_SAVE_INTERVAL_MS) {
        const data = getSerializableProject();
        await idbSet(getProjectStorageKey(), data);
        await idbSet(STORAGE_KEY, data);
        lastAutoSaveTime = Date.now();
        autoSaveScheduled = false;
        return;
    }

    // 아직 인터벌이 안 됐으면 남은 시간 후 예약 (중복 예약 방지)
    if (!autoSaveScheduled) {
        autoSaveScheduled = true;
        const remaining = AUTO_SAVE_INTERVAL_MS - (now - lastAutoSaveTime);
        setTimeout(() => {
            autoSaveScheduled = false;
            autoSave(true);
        }, remaining);
    }
}

async function loadAutoSave() {
    const data = await idbGet(STORAGE_KEY);
    if (!data) return false;

    try {
        await loadProjectData(data);
        return true;
    } catch (error) {
        console.error("자동저장 불러오기 실패:", error);
        return false;
    }
}

window.addEventListener("beforeunload", (e) => {
    if (!hasUnsavedChanges) return;
    autoSave(true);
    e.preventDefault();
    e.returnValue = "";
});

async function loadProjectData(rawData) {
    const savedWidth = Number(rawData.canvasWidth) || LEGACY_CANVAS_WIDTH;
    const savedHeight = Number(rawData.canvasHeight) || LEGACY_CANVAS_HEIGHT;

    const data = migrateProjectDataToCurrentCanvas(rawData);
    data.pages = await migrateDrawingsToCurrentCanvas(data.pages || [], savedWidth, savedHeight);

    projectTitle = data.projectTitle || "제목";
    projectId = data.projectId || generateProjectId(); // 구버전 파일엔 없으므로 새로 생성
    pageViewMode = "single";
    projectMemo = data.projectMemo || "";
    cutStrokeWidth = Number.isFinite(Number(data.cutStrokeWidth)) ? Number(data.cutStrokeWidth) : 6;
    dialogueStrokeWidth = Number.isFinite(Number(data.dialogueStrokeWidth)) ? Number(data.dialogueStrokeWidth) : 4;
    bubbleFontSize = Number.isFinite(Number(data.bubbleFontSize)) ? Number(data.bubbleFontSize) : 42;
    narrationFontSize = Number.isFinite(Number(data.narrationFontSize)) ? Number(data.narrationFontSize) : 42;
    bubbleFontFamily = data.bubbleFontFamily === "batang" ? "batang" : "dotum";
    narrationFontFamily = data.narrationFontFamily === "dotum" ? "dotum" : "batang";
    memoFontSize = Number.isFinite(Number(data.memoFontSize)) ? Number(data.memoFontSize) : 44;
    showCutNumbers = data.showCutNumbers === true;
    showGuides = data.showGuides !== false;
    bindingDirection = "ltr";
    syncCutSettingInputs();

    characters = (data.characters || []).map(c => ({ ...c }));
    nextCharacterId = characters.reduce((max, c) => Math.max(max, c.numId || 0), 0) + 1;
    selectedCharacterTag = null;

    const memoPanelInput = document.getElementById("memoPanelInput");

    if (memoPanelInput) {
    memoPanelInput.value = projectMemo;
}

    if (projectTitleInput) {
        projectTitleInput.value = projectTitle;
    }

    pages = (data.pages || [createEmptyPage()]).map(page => ({
        drawing: page.drawing || "",
        drawingLayers: (page.drawingLayers || []).map(l => ({
            id: l.id,
            name: l.name,
            dataUrl: l.dataUrl || "",
            opacity: (l.opacity !== undefined) ? l.opacity : 1,
            visible: (l.visible !== undefined) ? l.visible : true
        })),
        cuts: (page.cuts || []).map(cut => ({
            points: (cut.points || []).map(p => ({ x: p.x, y: p.y })),
            openCut: !!cut.openCut,
            freeContainer: !!cut.freeContainer,
            memo: cut.memo || "",
            memoX: cut.memoX,
            memoY: cut.memoY,
            memos: cut.memos ? cut.memos.map(m => ({ ...m })) : [],
            bubbles: cut.bubbles ? cut.bubbles.map(b => ({ ...b })) : [],
            narrations: cut.narrations ? cut.narrations.map(n => ({ ...n })) : []
        })),
        characterTags: (page.characterTags || []).map(tag => ({ ...tag }))
    }));

    // 레이어 ID 카운터 충돌 방지
    nextDrawingLayerId = 1;
    pages.forEach(p => {
        (p.drawingLayers || []).forEach(l => {
            const n = parseInt((l.id || "").replace("layer_", ""), 10);
            if (!isNaN(n) && n >= nextDrawingLayerId) nextDrawingLayerId = n + 1;
        });
    });

    nextTagId = Math.max(1, ...pages.flatMap(p => p.characterTags.map(t => t.numId || 0))) + 1;

    if (!pages.length) {
        pages = [createEmptyPage()];
    }

    currentPageIndex = data.currentPageIndex || 0;

    if (currentPageIndex >= pages.length) {
        currentPageIndex = pages.length - 1;
    }

    cuts = pages[currentPageIndex].cuts;
    loadCurrentPage();
    renderCharacterList();
}

async function saveToRecentProjects() {
    const data = getSerializableProject();

    const recent = (await idbGet(RECENT_PROJECTS_KEY)) || [];

    const item = {
        id: projectId,
        title: projectTitle || "제목",
        savedAt: new Date().toLocaleString(),
        data
    };

    // 같은 projectId면 덮어씀, 다른 id면 새 항목으로 추가
    const filtered = recent.filter(p => p.id !== projectId);
    filtered.unshift(item);

    await idbSet(RECENT_PROJECTS_KEY, filtered.slice(0, 10));
}

function saveProjectFile() {
    const data = getSerializableProject();

    const blob = new Blob(
        [JSON.stringify(data)],
        { type: "application/json" }
    );

    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");

    link.href = url;
    link.download = `${getSafeProjectTitle()}.json`;
    link.click();

    URL.revokeObjectURL(url);
}

function loadProjectFile(event) {
    const file = event.target.files[0];
    if (!file) return;

    const reader = new FileReader();

    reader.onload = async (e) => {
        try {
            const data = JSON.parse(e.target.result);
            await loadProjectData(data);
            await autoSave(true);
            markAutoSaved();
        } catch {
            alert("파일을 불러올 수 없습니다.");
        }
    };

    reader.readAsText(file);
}

/* =========================
   페이지
========================= */

function saveCurrentPage() {
    saveCurrentDrawing();
    pages[currentPageIndex].cuts = cuts;
}

function loadCurrentPage() {
    canvas.innerHTML = "";
    mainSvg = null;
    contentGroup = null;
    overlaySvg = null;
    getOrCreateSnapGrid(); // snapGrid 먼저
    getOrCreateMainSvg();  // mainSvg 생성 (컷 그룹 + contentGroup 포함)

    selectedCut = null;
    selectedBubble = null;
    selectedNarration = null;
    selectedMemo = null;
    selectedCharacterTag = null;
    drawingHistory = [];
    drawingRedoHistory = [];

    cuts = pages[currentPageIndex].cuts || [];

    const savedCuts = cuts.map(cut => ({
        points: cut.points.map(p => ({ x: p.x, y: p.y })),
        openCut: !!cut.openCut,
        freeContainer: !!cut.freeContainer,
        memo: cut.memo || "",
        memoX: cut.memoX,
        memoY: cut.memoY,
        memos: getCutMemos(cut).map(m => ({ ...m })),
        bubbles: cut.bubbles ? cut.bubbles.map(b => ({ ...b })) : [],
        narrations: cut.narrations ? cut.narrations.map(n => ({ ...n })) : []
    }));

    cuts = [];
    pages[currentPageIndex].cuts = cuts;

    setupPageGuide();

    savedCuts.forEach(cutData => {
        createPolygonCut(
            cutData.points,
            false,
            cutData.memo,
            cutData.bubbles,
            cutData.narrations,
            cutData.memoX,
            cutData.memoY,
            cutData.memos,
            cutData.openCut
        );
        if (cutData.freeContainer) {
            const restoredCut = cuts[cuts.length - 1];
            restoredCut.freeContainer = true;
            applyCutStroke(restoredCut);
        }
    });

    setupDrawingCanvas(); // 드로잉 레이어 canvas들 추가됨
    setDrawingMode(drawingMode);

    // 드로잉 레이어 위에 mainSvg 재배치 (말풍선이 그림 위에 보여야 함)
    if (mainSvg) canvas.appendChild(mainSvg);
    rebuildOverlay(); // contentGroup에 말풍선/나레이션/메모 최종 배치

    if (!pages[currentPageIndex].characterTags) {
        pages[currentPageIndex].characterTags = [];
    }
    renderCharacterTags();

    updatePageInfo();
    updateSidePanel();
}

function updatePageInfo() {
    if (pageInfo) pageInfo.textContent = `${currentPageIndex + 1}P / ${pages.length}P`;
    pageList.innerHTML = "";

    pages.forEach((page, index) => {
        pageList.appendChild(createPageThumb(page, index));
    });
}

function createPageThumb(page, index) {
    const thumb = document.createElement("button");
    thumb.type = "button";
    thumb.className = "pageThumb";
    thumb.draggable = true;
    thumb.textContent = `${index + 1}p`;

    if (index === currentPageIndex) {
        thumb.classList.add("active");
    }

    thumb.addEventListener("click", () => {
        saveCurrentPage();
        currentPageIndex = index;
        loadCurrentPage();
        autoSave();
    });

    thumb.addEventListener("contextmenu", (e) => {
        showPageContextMenu(e, index);
    });

    thumb.addEventListener("dragstart", (e) => {
        draggedPageIndex = index;
        thumb.classList.add("dragging");
        e.dataTransfer.effectAllowed = "move";
    });

    thumb.addEventListener("dragend", () => {
        draggedPageIndex = null;
        thumb.classList.remove("dragging");

        document.querySelectorAll(".pageThumb").forEach(t => {
            t.classList.remove("dragOver");
        });
    });

    thumb.addEventListener("dragover", (e) => {
        e.preventDefault();

        if (draggedPageIndex === null) return;
        if (draggedPageIndex === index) return;

        thumb.classList.add("dragOver");
    });

    thumb.addEventListener("dragleave", () => {
        thumb.classList.remove("dragOver");
    });

    thumb.addEventListener("drop", (e) => {
        e.preventDefault();

        if (draggedPageIndex === null) return;
        if (draggedPageIndex === index) return;

        saveHistory();
        saveCurrentPage();

        const movedPage = pages.splice(draggedPageIndex, 1)[0];
        pages.splice(index, 0, movedPage);
        currentPageIndex = index;

        loadCurrentPage();
        autoSave();
    });

    return thumb;
}

function deletePage() {
    if (pages.length === 1) {
        alert("최소 1페이지는 있어야 합니다.");
        return;
    }

    const pageNumber = currentPageIndex + 1;

    const ok = confirm(
        `${pageNumber}P를 삭제할까요?\n삭제한 페이지는 실행 취소 전까지 사라집니다.`
    );

    if (!ok) return;

    saveHistory();
    saveCurrentPage();

    pages.splice(currentPageIndex, 1);

    if (currentPageIndex >= pages.length) {
        currentPageIndex = pages.length - 1;
    }

    loadCurrentPage();
    autoSave();
}

function duplicatePage(index) {
    if (index === null || index === undefined) return;

    saveHistory();
    saveCurrentPage();

    const source = pages[index];
    const copiedPage = JSON.parse(JSON.stringify(serializePage(source)));

    pages.splice(index + 1, 0, copiedPage);
    currentPageIndex = index + 1;

    loadCurrentPage();
    autoSave();
}

function addPageAfter(index) {
    if (index === null || index === undefined) return;

    saveHistory();
    saveCurrentPage();

    pages.splice(index + 1, 0, createEmptyPage());

    currentPageIndex = index + 1;

    loadCurrentPage();
    autoSave();
}

/* 현재 화면에서 보이는 캔버스 영역의 중앙 좌표(캔버스 내부 px)를 반환 */
function getViewportCenterInCanvas() {
    const viewport = document.getElementById("pageCanvasViewport");
    if (!viewport || !currentScale) return { x: 144, y: 144 };

    const scrollTop = viewport.scrollTop;
    const scrollLeft = viewport.scrollLeft;
    const viewH = viewport.clientHeight;
    const viewW = viewport.clientWidth;

    const cx = (scrollLeft + viewW / 2) / currentScale;
    const cy = (scrollTop + viewH / 2) / currentScale;

    return {
        x: Math.round(clamp(cx, 50, CANVAS_WIDTH - 50)),
        y: Math.round(clamp(cy, 50, CANVAS_HEIGHT - 50))
    };
}

/* 컷 없이 말풍선/나레이션/메모 추가할 때 임시 바인딩할 가상 컷 영역 */
function getFreeplaceBounds() {
    const { x, y } = getViewportCenterInCanvas();
    return {
        minX: Math.max(33, x - 336),
        minY: Math.max(33, y - 216),
        maxX: Math.min(CANVAS_WIDTH - 33, x + 336),
        maxY: Math.min(CANVAS_HEIGHT - 33, y + 216)
    };
}

/* 컷이 없을 때 말풍선/나레이션/메모를 담을 임시 컨테이너 cut 생성 (저장용 아님) */
function getOrCreateFreeCut() {
    const { x, y } = getViewportCenterInCanvas();
    const hw = 336, hh = 216;
    const cx = clamp(x, 33 + hw, CANVAS_WIDTH - 33 - hw);
    const cy = clamp(y, 33 + hh, CANVAS_HEIGHT - 33 - hh);

    saveHistory();
    createPolygonCut(
        [
            { x: cx - hw, y: cy - hh },
            { x: cx + hw, y: cy - hh },
            { x: cx + hw, y: cy + hh },
            { x: cx - hw, y: cy + hh }
        ],
        false, "", [], [], null, null, [], true
    );
    autoSave();
    const cut = cuts[cuts.length - 1];
    cut.freeContainer = true; // 선/박스 완전 숨김 플래그
    applyCutStroke(cut);      // 즉시 투명 처리
    return cut;
}

function addDefaultCut(x = 144, y = 144) {
    saveHistory();
    createPolygonCut([
        { x, y },
        { x: x + 672, y },
        { x: x + 672, y: y + 432 },
        { x, y: y + 432 }
    ]);
    autoSave();
}

function addCutFromPageContext() {
    const targetPageIndex =
        contextPageIndex === null || contextPageIndex === undefined
            ? currentPageIndex
            : contextPageIndex;

    if (targetPageIndex !== currentPageIndex) {
        saveCurrentPage();
        currentPageIndex = targetPageIndex;
        loadCurrentPage();
    }

    const point = contextCutPoint || { x: 144, y: 144 };
    addDefaultCut(point.x, point.y);
    contextCutPoint = null;
}

/* =========================
   Undo / Redo
========================= */

function getProjectSnapshot() {
    const data = getSerializableProject();
    // 드로잉 레이어 dataUrl은 용량이 매우 크고(수백KB/레이어),
    // 히스토리에 쌓이면 메모리가 빠르게 고갈됨.
    // 컷/말풍선/나레이션/메모 undo/redo에는 드로잉이 필요 없으므로 제외.
    if (data.pages) {
        data.pages = data.pages.map(p => ({
            ...p,
            drawing: "",
            drawingLayers: (p.drawingLayers || []).map(l => ({
                id: l.id, name: l.name, opacity: l.opacity, visible: l.visible, dataUrl: ""
            }))
        }));
    }
    return data;
}

function saveHistory() {
    if (isRestoring) return;
    history.push(getProjectSnapshot());
    if (history.length > 30) history.shift(); // 최대 30단계로 제한
    redoHistory = [];
    markDirty(); // 편집 발생 → 즉시 미저장 표시
}

async function restoreProjectSnapshot(snapshot) {
    isRestoring = true;
    await loadProjectData(snapshot);
    isRestoring = false;
}

async function undo() {
    if (history.length === 0) return;
    redoHistory.push(getProjectSnapshot());
    await restoreProjectSnapshot(history.pop());
}

async function redo() {
    if (redoHistory.length === 0) return;
    history.push(getProjectSnapshot());
    await restoreProjectSnapshot(redoHistory.pop());
}

/* =========================
   가이드 / 스냅
========================= */

function setupPageGuide() {
    // 웹툰은 출판만화식 작업선/세이프존 점선 가이드가 필요 없어 제거.
    // 기존에 그려져 있던 가이드 요소(#pageGuide)가 있으면 정리만 한다.
    const oldGuide = document.getElementById("pageGuide");
    if (oldGuide) oldGuide.remove();
}

/* ── 드래그 중 스냅 그리드 오버레이 ── */

function getOrCreateSnapGrid() {
    let grid = document.getElementById("snapGrid");
    if (!grid) {
        grid = document.createElementNS("http://www.w3.org/2000/svg", "svg");
        grid.id = "snapGrid";
        Object.assign(grid.style, {
            position: "absolute",
            top: "0", left: "0",
            width: "100%", height: "100%",
            pointerEvents: "none",
            zIndex: "9999",
            overflow: "visible",
            display: "none"
        });
        grid.setAttribute("pointer-events", "none");
        canvas.appendChild(grid);
    }
    return grid;
}

function showSnapGrid(activeSnap = { dx: 0, dy: 0 }, movingPoints = null, movingCut = null) {
    if (!snapEnabled) return;
    const grid = getOrCreateSnapGrid();
    grid.innerHTML = "";

    // 이 컷의 현재 bounds
    const mb = movingPoints ? getBounds(movingPoints) : null;

    // 수직 가이드선 (X)
    const allX = [...GUIDE_X];
    cuts.forEach(cut => {
        if (cut === movingCut || !cut.points) return;
        const b = getBounds(cut.points);
        allX.push(b.minX, b.maxX, (b.minX + b.maxX) / 2);
    });

    // 수평 가이드선 (Y)
    const allY = [...GUIDE_Y];
    cuts.forEach(cut => {
        if (cut === movingCut || !cut.points) return;
        const b = getBounds(cut.points);
        allY.push(b.minY, b.maxY, (b.minY + b.maxY) / 2);
    });

    // 어떤 선이 현재 스냅 대상인지 판별
    let snapX = null, snapY = null;
    if (mb) {
        const bx = [mb.minX, mb.maxX, (mb.minX + mb.maxX) / 2];
        const by = [mb.minY, mb.maxY, (mb.minY + mb.maxY) / 2];
        for (const gx of allX) {
            for (const tx of bx) {
                if (Math.abs(gx - tx) <= SNAP_DISTANCE) { snapX = gx; break; }
            }
            if (snapX !== null) break;
        }
        for (const gy of allY) {
            for (const ty of by) {
                if (Math.abs(gy - ty) <= SNAP_DISTANCE) { snapY = gy; break; }
            }
            if (snapY !== null) break;
        }
    }

    function makeLine(x1, y1, x2, y2, snapped) {
        const line = document.createElementNS("http://www.w3.org/2000/svg", "line");
        line.setAttribute("x1", x1); line.setAttribute("y1", y1);
        line.setAttribute("x2", x2); line.setAttribute("y2", y2);
        line.setAttribute("stroke", snapped ? "#ff4d4d" : "rgba(44,78,224,0.25)");
        line.setAttribute("stroke-width", snapped ? "2" : "1");
        line.setAttribute("pointer-events", "none");
        if (!snapped) line.setAttribute("stroke-dasharray", "6 5");
        return line;
    }

    // 수직선 그리기
    allX.forEach(x => {
        grid.appendChild(makeLine(x, 0, x, CANVAS_HEIGHT, x === snapX));
    });
    // 수평선 그리기
    allY.forEach(y => {
        grid.appendChild(makeLine(0, y, CANVAS_WIDTH, y, y === snapY));
    });

    grid.style.display = "block";
}

function hideSnapGrid() {
    const grid = document.getElementById("snapGrid");
    if (grid) grid.style.display = "none";
}

function snapValue(value, guides) {
    if (!snapEnabled) return value;

    for (const guide of guides) {
        if (Math.abs(value - guide) <= SNAP_DISTANCE) {
            return guide;
        }
    }

    return value;
}

function getCutSnapOffset(points, movingCut = null) {
    if (!snapEnabled) return { dx: 0, dy: 0 };

    const b = getBounds(points);
    const centerX = (b.minX + b.maxX) / 2;
    const centerY = (b.minY + b.maxY) / 2;
    const xPairs = [
        { target: b.minX, guide: GUIDE_X[0] },
        { target: b.minX, guide: GUIDE_X[1] },
        { target: b.maxX, guide: GUIDE_X[2] },
        { target: b.maxX, guide: GUIDE_X[3] }
    ];
    const yPairs = [
        { target: b.minY, guide: GUIDE_Y[0] },
        { target: b.minY, guide: GUIDE_Y[1] },
        { target: b.maxY, guide: GUIDE_Y[2] },
        { target: b.maxY, guide: GUIDE_Y[3] }
    ];
    cuts.forEach(cut => {
        if (!cut || cut === movingCut || !cut.points) return;

        const other = getBounds(cut.points);
        const otherCenterX = (other.minX + other.maxX) / 2;
        const otherCenterY = (other.minY + other.maxY) / 2;

        xPairs.push(
            { target: b.minX, guide: other.minX },
            { target: centerX, guide: otherCenterX },
            { target: b.maxX, guide: other.maxX }
        );

        yPairs.push(
            { target: b.minY, guide: other.minY },
            { target: centerY, guide: otherCenterY },
            { target: b.maxY, guide: other.maxY }
        );
    });

    let snapDx = 0;
    let snapDy = 0;

    for (const pair of xPairs) {
        const diff = pair.guide - pair.target;
        if (Math.abs(diff) <= SNAP_DISTANCE) {
            snapDx = diff;
        }
    }

    for (const pair of yPairs) {
        const diff = pair.guide - pair.target;
        if (Math.abs(diff) <= SNAP_DISTANCE) {
            snapDy = diff;
        }
    }

    return { dx: snapDx, dy: snapDy };
}

/* =========================
   컷 / 말풍선 / 나레이션
========================= */

function getBounds(points) {
    return {
        minX: Math.min(...points.map(p => p.x)),
        minY: Math.min(...points.map(p => p.y)),
        maxX: Math.max(...points.map(p => p.x)),
        maxY: Math.max(...points.map(p => p.y))
    };
}

function getCutNumberPosition(cut) {
    const bounds = getBounds(cut.points);
    const corner = cut.points.reduce((best, point) => {
        const bestScore = Math.abs(best.x - bounds.minX) + Math.abs(best.y - bounds.minY);
        const pointScore = Math.abs(point.x - bounds.minX) + Math.abs(point.y - bounds.minY);
        return pointScore < bestScore ? point : best;
    }, cut.points[0]);

    return {
        x: corner.x + 24,
        y: corner.y + 48
    };
}

function applyCutStroke(cut, isSelected = cut === selectedCut) {
    const isOpen = !!cut.openCut;

    if (cut.freeContainer) {
        // 자유배치 컨테이너: 선택됐어도 아무것도 안 보임
        cut.polygon.setAttribute("stroke", "none");
        cut.polygon.setAttribute("stroke-width", "0");
        cut.polygon.setAttribute("stroke-dasharray", "");
        cut.polygon.setAttribute("fill", "transparent");
        // 핸들도 숨김
        (cut.handles || []).forEach(h => h.setAttribute("display", "none"));
        (cut.resizeHandles || []).forEach(h => h.setAttribute("display", "none"));
        cut.numberText.setAttribute("display", "none");
        return;
    }

    cut.polygon.setAttribute("stroke", isSelected ? "#2f80ff" : (isOpen ? "#777" : "black"));
    cut.polygon.setAttribute("stroke-width", isOpen ? Math.max(1, cutStrokeWidth - 1) : cutStrokeWidth);
    cut.polygon.setAttribute("stroke-dasharray", isOpen ? "28 20" : "");
    cut.polygon.setAttribute("fill", isSelected ? "rgba(47, 128, 255, 0.06)" : "transparent");
    cut.numberText.setAttribute("display", showCutNumbers ? "block" : "none");
}

function toggleOpenCut(cut) {
    if (!cut) return;

    saveHistory();
    cut.openCut = !cut.openCut;
    applyCutStroke(cut);
    updatePageInfo();
    autoSave();
}

function createCornerHandle(type) {
    const h = document.createElementNS("http://www.w3.org/2000/svg", "rect");
    h.setAttribute("width", "18");
    h.setAttribute("height", "18");
    h.setAttribute("fill", "#2f80ff");
    h.setAttribute("stroke", "white");
    h.setAttribute("stroke-width", "3");
    h.setAttribute("display", "none");
    h.dataset.type = type;
    h.style.cursor = type === "tl" || type === "br" ? "nwse-resize" : "nesw-resize";
    return h;
}

function createPolygonCut(points, shouldSelect = true, memo = "", bubbles = [], narrations = [], memoX = null, memoY = null, memos = [], openCut = false) {
    getOrCreateMainSvg(); // mainSvg 보장

    // 컷 그룹 (<g>) — 컷 polygon + 핸들만 담음
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "g");
    svg.classList.add("polygonCut");
    // pointer-events는 자식 요소가 직접 받음
    mainSvg.insertBefore(svg, contentGroup); // contentGroup 앞에 삽입 (말풍선이 항상 위에)

    const polygon = document.createElementNS("http://www.w3.org/2000/svg", "polygon");
    polygon.setAttribute("fill", "transparent");
    polygon.setAttribute("stroke", "black");
    polygon.setAttribute("stroke-width", cutStrokeWidth);
    polygon.style.cursor = "move";
    polygon.style.pointerEvents = "all";

    const numberText = document.createElementNS("http://www.w3.org/2000/svg", "text");
    numberText.setAttribute("font-size", "27");
    numberText.setAttribute("font-weight", "bold");
    numberText.setAttribute("fill", "black");
    numberText.style.pointerEvents = "none";

    const resizeHandles = ["tl", "tr", "bl", "br"].map(createCornerHandle);

    svg.appendChild(polygon);
    svg.appendChild(numberText);
    resizeHandles.forEach(h => svg.appendChild(h));

    const cutData = {
        svg,
        polygon,
        handles: [],
        points,
        openCut,
        numberText,
        resizeHandles,
        memo,
        memoX,
        memoY,
        memos,
        bubbles,
        narrations,
        bubbleElements: [],
        narrationElements: [],
        memoTextElements: []
    };

    getCutMemos(cutData);
    normalizeCutLayers(cutData);

    cuts.push(cutData);
    pages[currentPageIndex].cuts = cuts;

    points.forEach((point, index) => {
        const SIZE = 14;
        const handle = document.createElementNS("http://www.w3.org/2000/svg", "rect");
        handle.setAttribute("width", SIZE);
        handle.setAttribute("height", SIZE);
        handle.setAttribute("fill", "white");
        handle.setAttribute("stroke", "none");
        handle.setAttribute("display", "none");
        handle.style.cursor = "move";

        svg.appendChild(handle);
        cutData.handles.push(handle);

        handle.addEventListener("pointerdown", (e) => {
            e.preventDefault();
            e.stopPropagation();
            saveHistory();
            selectCut(cutData);

            const startX = point.x;
            const startY = point.y;
            const startMouseX = e.clientX;
            const startMouseY = e.clientY;

            function moveHandle(event) {
                const dx = (event.clientX - startMouseX) / currentScale;
                const dy = (event.clientY - startMouseY) / currentScale;

                // 위아래(Y축)만 스냅, X는 자유 이동
                points[index].x = startX + dx;
                points[index].y = snapValue(startY + dy, GUIDE_Y);

                updateCut(cutData); // SVG 좌표만 갱신 (가벼움)
                showSnapGrid({}, points, cutData); // 스냅 위치 반영
            }

            function stopMove() {
                document.removeEventListener("pointermove", moveHandle);
                document.removeEventListener("pointerup", stopMove);
                hideSnapGrid();
                updatePageInfo(); // 손 뗄 때 한 번만
                autoSave();
            }

            handle.setPointerCapture(e.pointerId);
            showSnapGrid({}, points, cutData); // 드래그 시작 시 그리드 표시
            document.addEventListener("pointermove", moveHandle);
            document.addEventListener("pointerup", stopMove);
        });
    });

    polygon.addEventListener("pointerdown", (e) => {
        e.preventDefault();
        saveHistory();
        selectCut(cutData);

        const startX = e.clientX;
        const startY = e.clientY;
        const originalPoints = points.map(p => ({ x: p.x, y: p.y }));
        const originalBubbles = cutData.bubbles.map(b => ({ ...b }));
        const originalNarrations = cutData.narrations.map(n => ({ ...n }));
        const originalMemos = getCutMemos(cutData).map(m => ({ ...m }));

        function moveCut(event) {
            const dx = (event.clientX - startX) / currentScale;
            const dy = (event.clientY - startY) / currentScale;

            points.forEach((p, i) => {
                p.x = originalPoints[i].x + dx;
                p.y = originalPoints[i].y + dy;
            });

            cutData.bubbles.forEach((b, i) => {
                b.x = originalBubbles[i].x + dx;
                b.y = originalBubbles[i].y + dy;
            });

            cutData.narrations.forEach((n, i) => {
                n.x = originalNarrations[i].x + dx;
                n.y = originalNarrations[i].y + dy;
            });

            getCutMemos(cutData).forEach((m, i) => {
                m.x = originalMemos[i].x + dx;
                m.y = originalMemos[i].y + dy;
            });

            const snap = getCutSnapOffset(points, cutData);

            if (snap.dx !== 0 || snap.dy !== 0) {
                points.forEach(p => {
                    p.x += snap.dx;
                    p.y += snap.dy;
                });

                cutData.bubbles.forEach(b => {
                    b.x += snap.dx;
                    b.y += snap.dy;
                });

                cutData.narrations.forEach(n => {
                    n.x += snap.dx;
                    n.y += snap.dy;
                });

                getCutMemos(cutData).forEach(m => {
                    m.x += snap.dx;
                    m.y += snap.dy;
                });
            }

            updateCut(cutData); // SVG만 갱신
            showSnapGrid({}, points, cutData); // 스냅 위치 반영
        }

        function stopMove() {
            document.removeEventListener("pointermove", moveCut);
            document.removeEventListener("pointerup", stopMove);
            hideSnapGrid();
            updatePageInfo(); // 손 뗄 때 한 번만
            autoSave();
        }

        showSnapGrid({}, points, cutData); // 드래그 시작 시 그리드 표시
        document.addEventListener("pointermove", moveCut);
        document.addEventListener("pointerup", stopMove);
    });

    resizeHandles.forEach(handle => {
        handle.addEventListener("pointerdown", (e) => {
            e.preventDefault();
            e.stopPropagation();
            saveHistory();
            selectCut(cutData);

            const type = handle.dataset.type;
            const startMouseX = e.clientX;
            const startMouseY = e.clientY;
            const originalPoints = points.map(p => ({ x: p.x, y: p.y }));
            const originalBubbles = cutData.bubbles.map(b => ({ ...b }));
            const originalNarrations = cutData.narrations.map(n => ({ ...n }));
            const originalMemos = getCutMemos(cutData).map(m => ({ ...m }));
            const bounds = getBounds(originalPoints);

            function resizeCut(event) {
                const dx = (event.clientX - startMouseX) / currentScale;
                const dy = (event.clientY - startMouseY) / currentScale;

                let newMinX = bounds.minX;
                let newMaxX = bounds.maxX;
                let newMinY = bounds.minY;
                let newMaxY = bounds.maxY;

                if (type.includes("l")) newMinX = bounds.minX + dx;
                if (type.includes("r")) newMaxX = bounds.maxX + dx;
                if (type.includes("t")) newMinY = bounds.minY + dy;
                if (type.includes("b")) newMaxY = bounds.maxY + dy;

                newMinX = snapValue(newMinX, GUIDE_X);
                newMaxX = snapValue(newMaxX, GUIDE_X);
                newMinY = snapValue(newMinY, GUIDE_Y);
                newMaxY = snapValue(newMaxY, GUIDE_Y);

                if (newMaxX - newMinX < 40) return;
                if (newMaxY - newMinY < 40) return;

                const scaleX = (newMaxX - newMinX) / (bounds.maxX - bounds.minX);
                const scaleY = (newMaxY - newMinY) / (bounds.maxY - bounds.minY);

                points.forEach((p, i) => {
                    p.x = newMinX + (originalPoints[i].x - bounds.minX) * scaleX;
                    p.y = newMinY + (originalPoints[i].y - bounds.minY) * scaleY;
                });

                cutData.bubbles.forEach((b, i) => {
                    b.x = newMinX + (originalBubbles[i].x - bounds.minX) * scaleX;
                    b.y = newMinY + (originalBubbles[i].y - bounds.minY) * scaleY;
                    b.rx = originalBubbles[i].rx * scaleX;
                    b.ry = originalBubbles[i].ry * scaleY;
                });

                cutData.narrations.forEach((n, i) => {
                    n.x = newMinX + (originalNarrations[i].x - bounds.minX) * scaleX;
                    n.y = newMinY + (originalNarrations[i].y - bounds.minY) * scaleY;
                    n.w = originalNarrations[i].w * scaleX;
                    n.h = originalNarrations[i].h * scaleY;
                });

                getCutMemos(cutData).forEach((m, i) => {
                    m.x = newMinX + (originalMemos[i].x - bounds.minX) * scaleX;
                    m.y = newMinY + (originalMemos[i].y - bounds.minY) * scaleY;
                });

                updateCut(cutData); // SVG만 갱신
                showSnapGrid({}, points, cutData); // 스냅 위치 반영
            }

            function stopResize() {
                document.removeEventListener("pointermove", resizeCut);
                document.removeEventListener("pointerup", stopResize);
                hideSnapGrid();
                updatePageInfo(); // 손 뗄 때 한 번만
                autoSave();
            }

            showSnapGrid({}, points, cutData); // 드래그 시작 시 그리드 표시
            document.addEventListener("pointermove", resizeCut);
            document.addEventListener("pointerup", stopResize);
        });
    });

    updateCut(cutData);
    updateCutNumbers();
    updatePageInfo();

    if (shouldSelect) selectCut(cutData);
    else updateSidePanel();
}

function selectCut(cut, bubble = null, narration = null, memo = null) {
    if (selectedCut) {
        applyCutStroke(selectedCut, false);
        selectedCut.handles.forEach(h => {
            h.setAttribute("fill", "white");
            h.setAttribute("display", "none");
        });
        selectedCut.resizeHandles.forEach(h => h.setAttribute("display", "none"));
    }

    selectedCut = cut;
    selectedBubble = bubble;
    selectedNarration = narration;
    selectedMemo = memo;

    applyCutStroke(selectedCut, true);
    selectedCut.handles.forEach(h => {
        h.setAttribute("fill", "#2f80ff");
        h.setAttribute("display", "block");
    });
    selectedCut.resizeHandles.forEach(h => h.setAttribute("display", "block"));

    updateAll();
    updateSidePanel();
}

function clearSelection() {
    closeInlineEditor();

    if (selectedCut) {
        applyCutStroke(selectedCut, false);
        selectedCut.handles.forEach(h => {
            h.setAttribute("fill", "white");
            h.setAttribute("display", "none");
        });
        selectedCut.resizeHandles.forEach(h => h.setAttribute("display", "none"));
    }

    selectedCut = null;
    selectedBubble = null;
    selectedNarration = null;
    selectedMemo = null;

    if (selectedCharacterTag) {
        selectedCharacterTag = null;
        canvas.querySelectorAll(".characterTag.selected").forEach(el => el.classList.remove("selected"));
    }

    updateAll();
    updateSidePanel();
}

function updateAll() {
    cuts.forEach(cut => {
        updateBubbles(cut);
        updateNarrations(cut);
        updateMemoText(cut);
        // polygon/handle 업데이트만 (콘텐츠는 rebuildOverlay에서)
        cut.polygon.setAttribute("points", cut.points.map(p => `${p.x},${p.y}`).join(" "));
        applyCutStroke(cut);
    });
    rebuildOverlay();
    updatePageInfo();
}

function updateCut(cut) {
    cut.polygon.setAttribute("points", cut.points.map(p => `${p.x},${p.y}`).join(" "));
    applyCutStroke(cut);

    cut.points.forEach((point, index) => {
        cut.handles[index].setAttribute("x", point.x - 7);
        cut.handles[index].setAttribute("y", point.y - 7);
    });

    const b = getBounds(cut.points);
    const numberPosition = getCutNumberPosition(cut);

    cut.numberText.setAttribute("x", numberPosition.x);
    cut.numberText.setAttribute("y", numberPosition.y);

    const size = 32;
    const inset = 24;

    const positions = {
        tl: [b.minX + inset, b.minY + inset],
        tr: [b.maxX - size - inset, b.minY + inset],
        bl: [b.minX + inset, b.maxY - size - inset],
        br: [b.maxX - size - inset, b.maxY - size - inset]
    };

    cut.resizeHandles.forEach(h => {
        const [x, y] = positions[h.dataset.type];
        h.setAttribute("x", x);
        h.setAttribute("y", y);
    });

    updateBubbles(cut);
    updateNarrations(cut);
    updateMemoText(cut);
    rebuildOverlay(); // 모든 컷 콘텐츠를 오버레이에 재배치
}

function updateCutNumbers() {
    cuts.forEach((cut, index) => {
        cut.numberText.textContent = index + 1;
        cut.numberText.setAttribute("display", showCutNumbers ? "block" : "none");
    });
}

function updateSidePanel() {
    const overlapRow = document.getElementById("bubbleOverlapRow");
    const overlapToggle = document.getElementById("bubbleOverlapToggle");

    if (!selectedCut) {
        cutTitle.textContent = "컷 선택 없음";
        dialogueInput.value = "";
        narrationInput.value = "";
        memoInput.value = "";
        dialogueInput.disabled = true;
        narrationInput.disabled = true;
        memoInput.disabled = true;
        if (overlapRow) overlapRow.style.display = "none";
        updateLayerButtons();
        return;
    }

    const cutIndex = cuts.indexOf(selectedCut) + 1;

    if (selectedBubble) {
        const bubbleIndex = selectedCut.bubbles.indexOf(selectedBubble) + 1;
        cutTitle.textContent = `컷 ${cutIndex} / 말풍선 ${bubbleIndex}`;
        dialogueInput.disabled = false;
        narrationInput.disabled = true;
        dialogueInput.value = selectedBubble.text || "";
        narrationInput.value = "나레이션을 선택하거나 추가하세요";
        if (overlapRow) overlapRow.style.display = "flex";
        if (overlapToggle) overlapToggle.checked = !!selectedBubble.overlap;
    } else if (selectedNarration) {
        const narrationIndex = selectedCut.narrations.indexOf(selectedNarration) + 1;
        cutTitle.textContent = `컷 ${cutIndex} / 나레이션 ${narrationIndex}`;
        dialogueInput.disabled = true;
        narrationInput.disabled = false;
        dialogueInput.value = "말풍선을 선택하거나 추가하세요";
        narrationInput.value = selectedNarration.text || "";
        if (overlapRow) overlapRow.style.display = "none";
    } else if (selectedMemo) {
        const memoIndex = getCutMemos(selectedCut).indexOf(selectedMemo) + 1;
        cutTitle.textContent = `컷 ${cutIndex} / 메모 ${memoIndex}`;
        dialogueInput.disabled = true;
        narrationInput.disabled = true;
        dialogueInput.value = "말풍선을 선택하거나 추가하세요";
        narrationInput.value = "나레이션을 선택하거나 추가하세요";
        if (overlapRow) overlapRow.style.display = "none";
    } else {
        cutTitle.textContent = `컷 ${cutIndex}`;
        dialogueInput.disabled = true;
        narrationInput.disabled = true;
        dialogueInput.value = "말풍선을 선택하거나 추가하세요";
        narrationInput.value = "나레이션을 선택하거나 추가하세요";
        if (overlapRow) overlapRow.style.display = "none";
    }

    memoInput.disabled = !selectedMemo;
    memoInput.value = selectedMemo ? (selectedMemo.text || "") : "메모를 선택하거나 추가하세요";
    updateLayerButtons();
}

function updateBubbles(cut) {
    cut.bubbleElements.forEach(el => {
        el.ellipse.remove();
        el.text.remove();
        el.resize.remove();
    });
    cut.bubbleElements = [];

    cut.bubbles.forEach((bubble) => {
        const ellipse = document.createElementNS("http://www.w3.org/2000/svg", "ellipse");
        ellipse.setAttribute("fill", "white");
        const strokeColor = bubble === selectedBubble ? "#2f80ff" : "black";
        ellipse.setAttribute("stroke", strokeColor);
        ellipse.setAttribute("stroke-width", dialogueStrokeWidth);
        ellipse.style.cursor = "move";
        ellipse.style.pointerEvents = "all";

        // 겹치기: screen 블렌드 모드 — 흰 fill이 아래 검은 선과 합성되면 흰색(선 지워짐)
        // stroke black은 screen에서도 검정 유지, 자기 선은 그대로
        if (bubble.overlap && bubble !== selectedBubble) {
            ellipse.style.mixBlendMode = "screen";
        } else {
            ellipse.style.mixBlendMode = "";
        }

        const text = document.createElementNS("http://www.w3.org/2000/svg", "text");
        text.setAttribute("text-anchor", "middle");
        text.setAttribute("dominant-baseline", "middle");
        text.setAttribute("font-size", bubbleFontSize);
        text.setAttribute("font-family", getTextFontFamily(bubbleFontFamily));
        text.style.pointerEvents = "none";

        const resize = document.createElementNS("http://www.w3.org/2000/svg", "rect");
        resize.setAttribute("width", "13");
        resize.setAttribute("height", "13");
        resize.setAttribute("fill", "white");
        resize.setAttribute("stroke", "#2f80ff");
        resize.setAttribute("stroke-width", "2.5");
        resize.setAttribute("display", bubble === selectedBubble ? "block" : "none");
        resize.style.cursor = "nwse-resize";
        resize.style.pointerEvents = "all";

        // 오버레이에 추가는 rebuildOverlay()에서 일괄 처리
        // cut.svg에는 넣지 않음

        ellipse.addEventListener("pointerdown", (e) => {
            e.preventDefault();
            e.stopPropagation();
            saveHistory();
            selectCut(cut, bubble, null);

            const startX = e.clientX;
            const startY = e.clientY;
            const originalX = bubble.x;
            const originalY = bubble.y;

            function moveBubble(event) {
                bubble.x = originalX + (event.clientX - startX) / currentScale;
                bubble.y = originalY + (event.clientY - startY) / currentScale;
                updateCut(cut);
            }

            function stopMove() {
                document.removeEventListener("pointermove", moveBubble);
                document.removeEventListener("pointerup", stopMove);
                updatePageInfo();
                autoSave();
            }

            document.addEventListener("pointermove", moveBubble);
            document.addEventListener("pointerup", stopMove);
        });

        ellipse.addEventListener("contextmenu", (e) => {
            e.preventDefault();
            e.stopPropagation();
            selectCut(cut, bubble, null, null);
            updateSidePanel();
            showCutContextMenu(e);
        });

        resize.addEventListener("pointerdown", (e) => {
            e.preventDefault();
            e.stopPropagation();
            saveHistory();
            selectCut(cut, bubble, null);

            const startX = e.clientX;
            const startY = e.clientY;
            const originalRx = bubble.rx;
            const originalRy = bubble.ry;

            function resizeBubble(event) {
                bubble.rx = Math.max(20, originalRx + (event.clientX - startX) / currentScale);
                bubble.ry = Math.max(15, originalRy + (event.clientY - startY) / currentScale);
                updateCut(cut);
            }

            function stopResize() {
                document.removeEventListener("pointermove", resizeBubble);
                document.removeEventListener("pointerup", stopResize);
                updatePageInfo();
                autoSave();
            }

            document.addEventListener("pointermove", resizeBubble);
            document.addEventListener("pointerup", stopResize);
        });

        ellipse.setAttribute("cx", bubble.x);
        ellipse.setAttribute("cy", bubble.y);
        ellipse.setAttribute("rx", bubble.rx);
        ellipse.setAttribute("ry", bubble.ry);

        text.innerHTML = "";
        const lines = (bubble.text || "").split("\n");

        lines.forEach((line, index) => {
            const tspan = document.createElementNS("http://www.w3.org/2000/svg", "tspan");
            tspan.setAttribute("x", bubble.x);
            tspan.setAttribute("dy", index === 0 ? 0 : bubbleFontSize + 4);
            tspan.textContent = line;
            text.appendChild(tspan);
        });

        text.setAttribute("x", bubble.x);
        text.setAttribute("y", bubble.y - ((lines.length - 1) * (bubbleFontSize + 4) / 2));

        resize.setAttribute("x", bubble.x + bubble.rx + 5);
        resize.setAttribute("y", bubble.y + bubble.ry + 5);

        cut.bubbleElements.push({ data: bubble, ellipse, text, resize });
    });
}

function updateNarrations(cut) {
    cut.narrationElements.forEach(el => {
        el.rect.remove();
        el.text.remove();
        el.resize.remove();
    });
    cut.narrationElements = [];

    cut.narrations.forEach((narration) => {
        const rect = document.createElementNS("http://www.w3.org/2000/svg", "rect");
        rect.setAttribute("fill", "white");
        rect.setAttribute("stroke", narration === selectedNarration ? "#2f80ff" : "black");
        rect.setAttribute("stroke-width", dialogueStrokeWidth);
        rect.style.cursor = "move";
        rect.style.pointerEvents = "all";

        const text = document.createElementNS("http://www.w3.org/2000/svg", "text");
        text.setAttribute("font-size", narrationFontSize);
        text.setAttribute("font-family", getTextFontFamily(narrationFontFamily));
        text.setAttribute("text-anchor", "middle");
        text.setAttribute("dominant-baseline", "middle");
        text.style.pointerEvents = "none";

        const resize = document.createElementNS("http://www.w3.org/2000/svg", "rect");
        resize.setAttribute("width", "13");
        resize.setAttribute("height", "13");
        resize.setAttribute("fill", "white");
        resize.setAttribute("stroke", "#2f80ff");
        resize.setAttribute("stroke-width", "2.5");
        resize.setAttribute("display", narration === selectedNarration ? "block" : "none");
        resize.style.cursor = "nwse-resize";
        resize.style.pointerEvents = "all";

        // 오버레이에 추가는 rebuildOverlay()에서 일괄 처리

        rect.addEventListener("pointerdown", (e) => {
            e.preventDefault();
            e.stopPropagation();
            saveHistory();
            selectCut(cut, null, narration);

            const startX = e.clientX;
            const startY = e.clientY;
            const originalX = narration.x;
            const originalY = narration.y;

            function moveNarration(event) {
                narration.x = originalX + (event.clientX - startX) / currentScale;
                narration.y = originalY + (event.clientY - startY) / currentScale;
                updateCut(cut);
            }

            function stopMove() {
                document.removeEventListener("pointermove", moveNarration);
                document.removeEventListener("pointerup", stopMove);
                updatePageInfo();
                autoSave();
            }

            document.addEventListener("pointermove", moveNarration);
            document.addEventListener("pointerup", stopMove);
        });

        rect.addEventListener("contextmenu", (e) => {
            e.preventDefault();
            e.stopPropagation();
            selectCut(cut, null, narration, null);
            updateSidePanel();
            showCutContextMenu(e);
        });

        resize.addEventListener("pointerdown", (e) => {
            e.preventDefault();
            e.stopPropagation();
            saveHistory();
            selectCut(cut, null, narration);

            const startX = e.clientX;
            const startY = e.clientY;
            const originalW = narration.w;
            const originalH = narration.h;

            function resizeNarration(event) {
                narration.w = Math.max(40, originalW + (event.clientX - startX) / currentScale);
                narration.h = Math.max(25, originalH + (event.clientY - startY) / currentScale);
                updateCut(cut);
            }

            function stopResize() {
                document.removeEventListener("pointermove", resizeNarration);
                document.removeEventListener("pointerup", stopResize);
                updatePageInfo();
                autoSave();
            }

            document.addEventListener("pointermove", resizeNarration);
            document.addEventListener("pointerup", stopResize);
        });

        rect.setAttribute("x", narration.x);
        rect.setAttribute("y", narration.y);
        rect.setAttribute("width", narration.w);
        rect.setAttribute("height", narration.h);

        text.innerHTML = "";
        const lines = (narration.text || "").split("\n");
        const centerX = narration.x + narration.w / 2;
        const centerY = narration.y + narration.h / 2;

        lines.forEach((line, index) => {
            const tspan = document.createElementNS("http://www.w3.org/2000/svg", "tspan");
            tspan.setAttribute("x", centerX);

            if (index === 0) {
                tspan.setAttribute("dy", -((lines.length - 1) * (narrationFontSize + 4) / 2));
            } else {
                tspan.setAttribute("dy", narrationFontSize + 4);
            }

            tspan.textContent = line;
            text.appendChild(tspan);
        });

        text.setAttribute("x", centerX);
        text.setAttribute("y", centerY);

        resize.setAttribute("x", narration.x + narration.w + 5);
        resize.setAttribute("y", narration.y + narration.h + 5);

        cut.narrationElements.push({ data: narration, rect, text, resize });
    });
}

function getMemoBounds(memo) {
    const lines = (memo || "").split("\n");
    const longestLine = Math.max(1, ...lines.map(line => line.length));

    return {
        width: Math.max(48, longestLine * memoFontSize * 0.8 + 16),
        height: Math.max(26, lines.length * (memoFontSize + 5) + 10)
    };
}

function updateMemoText(cut) {
    if (cut.memoTextElements) {
        cut.memoTextElements.forEach(el => {
            el.rect.remove();
            el.text.remove();
        });
    }

    cut.memoTextElements = [];

    getCutMemos(cut).forEach(memo => {
        if ((!memo.text || !memo.text.trim()) && memo !== selectedMemo) return;

        const memoBounds = getMemoBounds(memo.text || "메모");
        const rect = document.createElementNS("http://www.w3.org/2000/svg", "rect");
        rect.setAttribute("x", memo.x - 8);
        rect.setAttribute("y", memo.y - 20);
        rect.setAttribute("width", memoBounds.width);
        rect.setAttribute("height", memoBounds.height);
        rect.setAttribute("fill", memo === selectedMemo ? "rgba(47, 128, 255, 0.10)" : "transparent");
        rect.setAttribute("stroke", memo === selectedMemo ? "#2f80ff" : "transparent");
        rect.setAttribute("stroke-width", "1.5");
        rect.setAttribute("stroke-dasharray", "4 3");
        rect.style.cursor = "move";
        rect.style.pointerEvents = "all";

        const text = document.createElementNS("http://www.w3.org/2000/svg", "text");
        text.setAttribute("font-size", memoFontSize);
        text.setAttribute("font-weight", "600");
        text.setAttribute("fill", "#1f6fff");
        text.style.cursor = "move";
        text.style.pointerEvents = "all";

        const lines = (memo.text || "").split("\n");
        text.innerHTML = "";

        lines.forEach((line, index) => {
            const tspan = document.createElementNS("http://www.w3.org/2000/svg", "tspan");
            tspan.setAttribute("x", memo.x);
            tspan.setAttribute("dy", index === 0 ? 0 : memoFontSize + 5);
            tspan.textContent = line;
            text.appendChild(tspan);
        });

        text.setAttribute("x", memo.x);
        text.setAttribute("y", memo.y);

        function startMove(e) {
            e.preventDefault();
            e.stopPropagation();
            if (tryOpenInlineEditorFromPointer(e, cut, "memo", memo)) return;
            saveHistory();
            selectCut(cut, null, null, memo);

            const startX = e.clientX;
            const startY = e.clientY;
            const originalX = memo.x;
            const originalY = memo.y;

            function moveMemo(event) {
                memo.x = originalX + (event.clientX - startX) / currentScale;
                memo.y = originalY + (event.clientY - startY) / currentScale;
                updateCut(cut);
            }

            function stopMove() {
                document.removeEventListener("pointermove", moveMemo);
                document.removeEventListener("pointerup", stopMove);
                updatePageInfo();
                autoSave();
            }

            document.addEventListener("pointermove", moveMemo);
            document.addEventListener("pointerup", stopMove);
        }

        rect.addEventListener("pointerdown", startMove);
        text.addEventListener("pointerdown", startMove);

        function showMemoContextMenu(e) {
            e.preventDefault();
            e.stopPropagation();
            selectCut(cut, null, null, memo);
            updateSidePanel();
            showCutContextMenu(e);
        }

        rect.addEventListener("contextmenu", showMemoContextMenu);
        text.addEventListener("contextmenu", showMemoContextMenu);

        rect.addEventListener("dblclick", (e) => {
            e.preventDefault();
            e.stopPropagation();
            openInlineEditor(cut, "memo", memo);
        });
        text.addEventListener("dblclick", (e) => {
            e.preventDefault();
            e.stopPropagation();
            openInlineEditor(cut, "memo", memo);
        });

        // 오버레이에 추가는 rebuildOverlay()에서 일괄 처리
        cut.memoTextElements.push({ data: memo, rect, text });
    });
}

function addBubbleToCut(cut) {
    saveHistory();

    const bounds = getBounds(cut.points);
    const offset = (cut.bubbles || []).length * 29;

    const b = {
        x: clamp(bounds.minX + 106 + offset, bounds.minX + 72, Math.max(bounds.minX + 72, bounds.maxX - 72)),
        y: clamp(bounds.minY + 86 + offset, bounds.minY + 43, Math.max(bounds.minY + 43, bounds.maxY - 43)),
        rx: 77,
        ry: 41,
        text: ""
    };

    cut.bubbles.push(b);

    selectedCut = cut;
    selectedBubble = b;
    selectedNarration = null;
    selectedMemo = null;

    updateAll();
    updateSidePanel();
    autoSave();
}

function addNarrationToCut(cut) {
    saveHistory();

    const bounds = getBounds(cut.points);
    const offset = (cut.narrations || []).length * 23;
    const narrationWidth = Math.min(202, Math.max(134, bounds.maxX - bounds.minX - 48));

    const n = {
        x: clamp(bounds.minX + 24 + offset, bounds.minX + 12, Math.max(bounds.minX + 12, bounds.maxX - narrationWidth - 12)),
        y: clamp(bounds.minY + 24 + offset, bounds.minY + 12, Math.max(bounds.minY + 12, bounds.maxY - 62)),
        w: narrationWidth,
        h: 53,
        text: ""
    };

    cut.narrations.push(n);

    selectedCut = cut;
    selectedBubble = null;
    selectedNarration = n;
    selectedMemo = null;

    updateAll();
    updateSidePanel();
    autoSave();
}

function addMemoToCut(cut) {
    saveHistory();

    const bounds = getBounds(cut.points);
    const memos = getCutMemos(cut);
    const offset = memos.length * 23;

    const m = {
        x: bounds.minX + 24 + offset,
        y: bounds.minY + 67 + offset,
        text: "메모"
    };

    memos.push(m);

    selectedCut = cut;
    selectedBubble = null;
    selectedNarration = null;
    selectedMemo = m;

    updateAll();
    updateSidePanel();
    autoSave();
}

/* =========================
   등장인물 / 캔버스 위 이름표(캐릭터 태그)
   - characters: 프로젝트 전역 인물 목록 (이름 + 색상)
   - pages[i].characterTags: 페이지별로 캔버스에 배치된 이름표들
     { id, characterId, name, color, x, y }
========================= */

function renderCharacterList() {
    const list = document.getElementById("characterList");
    if (!list) return;

    list.innerHTML = "";

    if (characters.length === 0) {
        const empty = document.createElement("div");
        empty.className = "characterPanelEmpty";
        empty.textContent = "등장인물을 추가해보세요.";
        list.appendChild(empty);
        return;
    }

    characters.forEach(character => {
        const row = document.createElement("div");
        row.className = "characterRow";
        row.title = "클릭하면 현재 페이지에 이름표가 추가돼요";

        const dot = document.createElement("span");
        dot.className = "characterDot";
        dot.style.background = character.color;

        const name = document.createElement("span");
        name.className = "characterRowName";
        name.textContent = character.name;

        const deleteBtn = document.createElement("button");
        deleteBtn.className = "characterRowDelete";
        deleteBtn.type = "button";
        deleteBtn.textContent = "×";
        deleteBtn.title = "인물 삭제 (배치된 이름표는 남아요)";

        deleteBtn.addEventListener("click", (e) => {
            e.stopPropagation();
            deleteCharacter(character.id);
        });

        row.appendChild(dot);
        row.appendChild(name);
        row.appendChild(deleteBtn);

        row.addEventListener("click", () => {
            addCharacterTagToCurrentPage(character);
        });

        list.appendChild(row);
    });
}

function addCharacter(name, color) {
    const trimmed = (name || "").trim();
    if (!trimmed) return;

    saveHistory();

    characters.push({
        id: `char_${nextCharacterId++}`,
        numId: nextCharacterId - 1,
        name: trimmed,
        color: color || "#f7a501"
    });

    renderCharacterList();
    autoSave();
}

function deleteCharacter(characterId) {
    saveHistory();
    characters = characters.filter(c => c.id !== characterId);
    renderCharacterList();
    autoSave();
}

function addCharacterTagToCurrentPage(character) {
    saveHistory();

    const tags = pages[currentPageIndex].characterTags || (pages[currentPageIndex].characterTags = []);
    const offset = (tags.length % 8) * 19;

    const tag = {
        id: `tag_${nextTagId++}`,
        numId: nextTagId - 1,
        characterId: character.id,
        name: character.name,
        color: character.color,
        x: 125 + offset,
        y: 125 + offset
    };

    tags.push(tag);

    renderCharacterTags();
    selectCharacterTag(tag);
    autoSave();
}

function getCurrentCharacterTags() {
    return pages[currentPageIndex].characterTags || (pages[currentPageIndex].characterTags = []);
}

function renderCharacterTags() {
    canvas.querySelectorAll(".characterTag").forEach(el => el.remove());

    getCurrentCharacterTags().forEach(tag => {
        canvas.appendChild(createCharacterTagElement(tag));
    });
}

function createCharacterTagElement(tag) {
    const el = document.createElement("div");
    el.className = "characterTag";
    el.dataset.tagId = tag.id;
    el.style.setProperty("--tag-color", tag.color);
    el.style.left = `${tag.x}px`;
    el.style.top = `${tag.y}px`;

    if (selectedCharacterTag === tag) {
        el.classList.add("selected");
    }

    // 원형 점 제거 - 왼쪽 굵은 테두리로 색 포인트 표현 (CSS에서 처리)

    const label = document.createElement("span");
    label.className = "characterTagLabel";
    label.textContent = tag.name;

    const deleteBtn = document.createElement("button");
    deleteBtn.className = "characterTagDelete";
    deleteBtn.type = "button";
    deleteBtn.textContent = "×";
    deleteBtn.title = "이름표 삭제";

    el.appendChild(label);
    el.appendChild(deleteBtn);

    deleteBtn.addEventListener("pointerdown", (e) => e.stopPropagation());
    deleteBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        deleteCharacterTag(tag);
    });

    el.addEventListener("dblclick", (e) => {
        e.preventDefault();
        e.stopPropagation();
        openCharacterTagNameEditor(tag, el);
    });

    el.addEventListener("pointerdown", (e) => {
        if (e.target === deleteBtn) return;

        e.preventDefault();
        e.stopPropagation();
        selectCharacterTag(tag);

        const startX = e.clientX;
        const startY = e.clientY;
        const originalX = tag.x;
        const originalY = tag.y;
        let moved = false;

        function moveTag(event) {
            tag.x = originalX + (event.clientX - startX) / currentScale;
            tag.y = originalY + (event.clientY - startY) / currentScale;
            moved = true;
            el.style.left = `${tag.x}px`;
            el.style.top = `${tag.y}px`;
        }

        function stopMove() {
            document.removeEventListener("pointermove", moveTag);
            document.removeEventListener("pointerup", stopMove);
            if (moved) autoSave();
        }

        document.addEventListener("pointermove", moveTag);
        document.addEventListener("pointerup", stopMove);
    });

    return el;
}

function selectCharacterTag(tag) {
    selectedCharacterTag = tag;
    canvas.querySelectorAll(".characterTag").forEach(el => {
        el.classList.toggle("selected", el.dataset.tagId === tag.id);
    });
}

function deleteCharacterTag(tag) {
    saveHistory();
    const tags = getCurrentCharacterTags();
    const index = tags.indexOf(tag);
    if (index >= 0) tags.splice(index, 1);
    if (selectedCharacterTag === tag) selectedCharacterTag = null;
    renderCharacterTags();
    autoSave();
}

function openCharacterTagNameEditor(tag, tagEl) {
    const existing = document.querySelector(".characterTagNameEditor");
    if (existing) existing.remove();

    const rect = tagEl.getBoundingClientRect();
    const canvasRect = canvas.getBoundingClientRect();

    const editor = document.createElement("input");
    editor.type = "text";
    editor.className = "characterTagNameEditor";
    editor.value = tag.name;
    editor.maxLength = 12;

    editor.style.left = `${tag.x}px`;
    editor.style.top = `${tag.y}px`;
    editor.style.width = `${Math.max(120, (rect.width / currentScale))}px`;

    tagEl.style.visibility = "hidden";
    canvas.appendChild(editor);
    editor.focus();
    editor.select();

    let committed = false;

    function commit() {
        if (committed) return;
        committed = true;

        const value = editor.value.trim();
        if (value) tag.name = value;
        editor.remove();
        tagEl.style.visibility = "";
        renderCharacterTags();
        selectCharacterTag(tag);
        autoSave();
    }

    editor.addEventListener("blur", commit);
    editor.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
            e.preventDefault();
            commit();
        } else if (e.key === "Escape") {
            e.preventDefault();
            editor.value = tag.name;
            commit();
        }
    });
}

/* =========================
   드로잉
========================= */

function createLayerCanvas() {
    const c = document.createElement("canvas");
    c.className = "drawingLayerCanvas";
    c.width = CANVAS_WIDTH;
    c.height = CANVAS_HEIGHT;
    c.style.position = "absolute";
    c.style.top = "0";
    c.style.left = "0";
    c.style.width = "100%";
    c.style.height = "100%";
    c.style.pointerEvents = "none";
    return c;
}

function createDrawingCtx(canvas) {
    const ctx = canvas.getContext("2d", { desynchronized: true, willReadFrequently: false });
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.imageSmoothingEnabled = false;
    return ctx;
}

let _drawingEventTarget = null;

function _bindDrawingEvents() {
    if (_drawingEventTarget) {
        _drawingEventTarget.removeEventListener("pointerdown", startDrawing);
        _drawingEventTarget.removeEventListener("pointermove", _onPointerMove);
        _drawingEventTarget.removeEventListener("pointerup", stopDrawing);
        _drawingEventTarget.removeEventListener("pointerleave", _onPointerLeave);
        _drawingEventTarget = null;
    }

    const activeCanvas = getActiveDrawingCanvas();
    if (!activeCanvas) return;

    activeCanvas.style.pointerEvents = drawingMode === "select" ? "none" : "all";
    activeCanvas.addEventListener("pointerdown", startDrawing);
    activeCanvas.addEventListener("pointermove", _onPointerMove);
    activeCanvas.addEventListener("pointerup", stopDrawing);
    activeCanvas.addEventListener("pointerleave", _onPointerLeave);
    _drawingEventTarget = activeCanvas;
}

function _onPointerMove(e) {
    draw(e);
    if (drawingMode === "eraser") _updateEraserPos(e);
}

function _onPointerLeave(e) {
    stopDrawing(e);
    if (eraserCursor) eraserCursor.style.display = "none";
}

function _updateEraserPos(e) {
    if (!eraserCursor) return;
    const size = eraserSizeValue * currentScale;
    eraserCursor.style.display = "block";
    eraserCursor.style.width = `${size}px`;
    eraserCursor.style.height = `${size}px`;
    eraserCursor.style.transform = `translate(${e.clientX - size / 2}px, ${e.clientY - size / 2}px)`;
    eraserCursor.style.left = "0";
    eraserCursor.style.top = "0";
}

function setupDrawingCanvas() {
    // 기존 레이어 캔버스 제거
    document.querySelectorAll(".drawingLayerCanvas").forEach(c => c.remove());
    const oldCanvas = document.getElementById("drawingCanvas");
    if (oldCanvas) oldCanvas.remove();

    const pageData = pages[currentPageIndex];
    activeLayerIndex = 0;

    // 저장된 레이어 데이터가 있으면 복원, 없으면 기본 레이어 1개 생성
    let layerDefs = (pageData.drawingLayers && pageData.drawingLayers.length > 0)
        ? pageData.drawingLayers
        : [{ id: `layer_${nextDrawingLayerId++}`, name: "레이어 1", dataUrl: pageData.drawing || "", opacity: 1, visible: true }];

    drawingLayers = layerDefs.map((def, i) => {
        const c = createLayerCanvas();
        c.style.opacity = def.opacity !== undefined ? def.opacity : 1;
        c.style.display = (def.visible === false) ? "none" : "block";
        canvas.appendChild(c);

        const ctx = createDrawingCtx(c);

        const layer = {
            id: def.id || `layer_${nextDrawingLayerId++}`,
            name: def.name || `레이어 ${i + 1}`,
            canvas: c,
            ctx,
            opacity: (def.opacity !== undefined) ? def.opacity : 1,
            visible: (def.visible !== false)
        };

        // 저장된 그림 복원
        if (def.dataUrl) {
            const img = new Image();
            img.onload = () => {
                ctx.save();
                ctx.globalCompositeOperation = "source-over";
                ctx.clearRect(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);
                ctx.drawImage(img, 0, 0);
                ctx.restore();
            };
            img.src = def.dataUrl;
        }

        return layer;
    });

    // 레거시 page.drawing이 있으면 레이어 데이터 업데이트 (다음 저장부터 레이어로 관리)
    if (!pageData.drawingLayers || pageData.drawingLayers.length === 0) {
        pageData.drawingLayers = drawingLayers.map(l => ({
            id: l.id, name: l.name, dataUrl: "", opacity: l.opacity, visible: l.visible
        }));
    }

    updateActiveLayerPointerEvents();
    renderLayerPanel();

    // 이벤트를 활성 레이어 canvas에 직접 등록 (div 경유 없이 직접 받음)
    _bindDrawingEvents();

    // 하위 호환 헬퍼 업데이트
    drawingCanvas = getActiveDrawingCanvas();
    drawingCtx = getActiveDrawingCtx();

    // 드로잉 레이어가 추가된 후 mainSvg를 다시 맨 위로 (말풍선이 그림 위에)
    if (mainSvg && mainSvg.isConnected) {
        canvas.appendChild(mainSvg);
    }
}

function updateActiveLayerPointerEvents() {
    const isDrawing = drawingMode !== "select";

    // 펜/지우개 모드일 때 mainSvg가 이벤트를 가로채지 않도록
    if (mainSvg) {
        mainSvg.style.pointerEvents = isDrawing ? "none" : "auto";
    }

    drawingLayers.forEach((layer, i) => {
        if (!isDrawing) {
            layer.canvas.style.pointerEvents = "none";
        } else {
            layer.canvas.style.pointerEvents = (i === activeLayerIndex && layer.visible) ? "all" : "none";
        }
    });
}

function setActiveLayer(index) {
    if (index < 0 || index >= drawingLayers.length) return;
    saveCurrentDrawing();
    activeLayerIndex = index;
    drawingCanvas = getActiveDrawingCanvas();
    drawingCtx = getActiveDrawingCtx();
    updateActiveLayerPointerEvents();
    _bindDrawingEvents();
    renderLayerPanel();
}

function addDrawingLayer() {
    saveCurrentDrawing();
    const id = `layer_${nextDrawingLayerId++}`;
    const name = `레이어 ${drawingLayers.length + 1}`;
    const c = createLayerCanvas();
    canvas.appendChild(c);
    const ctx = c.getContext("2d");
    ctx.lineCap = "round";
    ctx.lineJoin = "round";

    const layer = { id, name, canvas: c, ctx, opacity: 1, visible: true };
    drawingLayers.push(layer);
    activeLayerIndex = drawingLayers.length - 1;
    drawingCanvas = getActiveDrawingCanvas();
    drawingCtx = getActiveDrawingCtx();
    updateActiveLayerPointerEvents();
    saveCurrentDrawing();
    renderLayerPanel();
}

function deleteDrawingLayer(index) {
    if (drawingLayers.length <= 1) {
        alert("레이어가 1개뿐이라 삭제할 수 없어요.");
        return;
    }
    saveCurrentDrawing();
    drawingLayers[index].canvas.remove();
    drawingLayers.splice(index, 1);
    if (activeLayerIndex >= drawingLayers.length) {
        activeLayerIndex = drawingLayers.length - 1;
    }
    drawingCanvas = getActiveDrawingCanvas();
    drawingCtx = getActiveDrawingCtx();
    updateActiveLayerPointerEvents();
    saveCurrentDrawing();
    renderLayerPanel();
}

function moveDrawingLayer(fromIndex, toIndex) {
    if (toIndex < 0 || toIndex >= drawingLayers.length) return;
    saveCurrentDrawing();
    const [layer] = drawingLayers.splice(fromIndex, 1);
    drawingLayers.splice(toIndex, 0, layer);
    // DOM 순서도 맞춤
    drawingLayers.forEach(l => canvas.appendChild(l.canvas));
    if (activeLayerIndex === fromIndex) activeLayerIndex = toIndex;
    else if (fromIndex < activeLayerIndex && toIndex >= activeLayerIndex) activeLayerIndex--;
    else if (fromIndex > activeLayerIndex && toIndex <= activeLayerIndex) activeLayerIndex++;
    drawingCanvas = getActiveDrawingCanvas();
    drawingCtx = getActiveDrawingCtx();
    updateActiveLayerPointerEvents();
    renderLayerPanel();
}

function setLayerOpacity(index, opacity) {
    const layer = drawingLayers[index];
    if (!layer) return;
    layer.opacity = opacity;
    layer.canvas.style.opacity = opacity;
    saveCurrentDrawing();
}

function setLayerVisible(index, visible) {
    const layer = drawingLayers[index];
    if (!layer) return;
    layer.visible = visible;
    layer.canvas.style.display = visible ? "block" : "none";
    updateActiveLayerPointerEvents();
    saveCurrentDrawing();
}

function setLayerName(index, name) {
    const layer = drawingLayers[index];
    if (!layer) return;
    layer.name = name;
    renderLayerPanel();
}

function renderLayerPanel() {
    const panel = document.getElementById("layerPanel");
    if (!panel) return;

    panel.innerHTML = "";

    // 레이어 추가 버튼 (상단)
    const addBtn = document.createElement("button");
    addBtn.className = "layerAddBtn";
    addBtn.textContent = "+ 추가";
    addBtn.addEventListener("click", () => addDrawingLayer());
    panel.appendChild(addBtn);

    // 레이어 목록 (위 = 마지막 인덱스, 아래 = 0번)
    for (let i = drawingLayers.length - 1; i >= 0; i--) {
        const layer = drawingLayers[i];
        const idx = i;

        const row = document.createElement("div");
        row.className = "layerRow" + (idx === activeLayerIndex ? " active" : "");

        // 보임/숨김 토글
        const eyeBtn = document.createElement("button");
        eyeBtn.className = "layerEyeBtn" + (layer.visible ? "" : " hidden");
        eyeBtn.title = layer.visible ? "숨기기" : "보이기";
        eyeBtn.innerHTML = layer.visible
            ? `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>`
            : `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"/><line x1="1" y1="1" x2="23" y2="23"/></svg>`;
        eyeBtn.addEventListener("click", (e) => {
            e.stopPropagation();
            setLayerVisible(idx, !layer.visible);
        });

        // 이름
        const nameEl = document.createElement("span");
        nameEl.className = "layerName";
        nameEl.textContent = layer.name;
        nameEl.title = "더블클릭해서 이름 변경";
        nameEl.addEventListener("dblclick", () => {
            const newName = prompt("레이어 이름:", layer.name);
            if (newName !== null && newName.trim()) setLayerName(idx, newName.trim());
        });

        // 불투명도 슬라이더
        const opacityWrap = document.createElement("div");
        opacityWrap.className = "layerOpacityWrap";

        const opacitySlider = document.createElement("input");
        opacitySlider.type = "range";
        opacitySlider.min = "0";
        opacitySlider.max = "100";
        opacitySlider.value = Math.round(layer.opacity * 100);
        opacitySlider.className = "layerOpacitySlider";
        opacitySlider.addEventListener("input", () => {
            setLayerOpacity(idx, opacitySlider.value / 100);
            opacityVal.textContent = opacitySlider.value + "%";
        });

        const opacityVal = document.createElement("span");
        opacityVal.className = "layerOpacityVal";
        opacityVal.textContent = Math.round(layer.opacity * 100) + "%";

        opacityWrap.appendChild(opacitySlider);
        opacityWrap.appendChild(opacityVal);

        // 순서 이동
        const upBtn = document.createElement("button");
        upBtn.className = "layerMoveBtn";
        upBtn.textContent = "↑";
        upBtn.title = "위로";
        upBtn.disabled = idx === drawingLayers.length - 1;
        upBtn.addEventListener("click", (e) => { e.stopPropagation(); moveDrawingLayer(idx, idx + 1); });

        const downBtn = document.createElement("button");
        downBtn.className = "layerMoveBtn";
        downBtn.textContent = "↓";
        downBtn.title = "아래로";
        downBtn.disabled = idx === 0;
        downBtn.addEventListener("click", (e) => { e.stopPropagation(); moveDrawingLayer(idx, idx - 1); });

        // 삭제
        const delBtn = document.createElement("button");
        delBtn.className = "layerDelBtn";
        delBtn.textContent = "✕";
        delBtn.title = "삭제";
        delBtn.addEventListener("click", (e) => { e.stopPropagation(); deleteDrawingLayer(idx); });

        row.appendChild(eyeBtn);
        row.appendChild(nameEl);
        row.appendChild(opacityWrap);
        row.appendChild(upBtn);
        row.appendChild(downBtn);
        row.appendChild(delBtn);

        row.addEventListener("click", () => setActiveLayer(idx));
        panel.appendChild(row);
    }
}

function compositeVisibleLayers() {
    const offscreen = document.createElement("canvas");
    offscreen.width = CANVAS_WIDTH;
    offscreen.height = CANVAS_HEIGHT;
    const ctx = offscreen.getContext("2d");
    drawingLayers.forEach(layer => {
        if (!layer.visible) return;
        ctx.save();
        ctx.globalAlpha = layer.opacity;
        ctx.drawImage(layer.canvas, 0, 0);
        ctx.restore();
    });
    return offscreen;
}

function saveCurrentDrawing() {
    if (!drawingLayers.length) return;
    pages[currentPageIndex].drawingLayers = drawingLayers.map(l => ({
        id: l.id,
        name: l.name,
        dataUrl: l.canvas ? l.canvas.toDataURL() : "",
        opacity: l.opacity,
        visible: l.visible
    }));
    pages[currentPageIndex].drawing = ""; // 레거시 필드 클리어
}

function setDrawingMode(mode) {
    drawingMode = mode;
    _bindDrawingEvents(); // 모드 변경 시 이벤트 타겟 갱신 (select↔pen↔eraser)

    const selectBtn = document.getElementById("selectBtn");
    const penBtn = document.getElementById("penBtn");
    const eraserBtn = document.getElementById("eraserBtn");
    const sizePopover = document.getElementById("penSizePopover");

    if (selectBtn) selectBtn.classList.remove("active");
    if (penBtn) penBtn.classList.remove("active");
    if (eraserBtn) eraserBtn.classList.remove("active");

    if (mode === "select") {
        updateActiveLayerPointerEvents();
        canvas.classList.remove("drawingActive");
        if (selectBtn) selectBtn.classList.add("active");
        if (sizePopover) sizePopover.classList.add("disabled");
    } else {
        updateActiveLayerPointerEvents();
        canvas.classList.add("drawingActive");

        if (selectedCut) {
            applyCutStroke(selectedCut, false);
            selectedCut.handles.forEach(h => {
                h.setAttribute("fill", "white");
                h.setAttribute("display", "none");
            });
            selectedCut.resizeHandles.forEach(h => h.setAttribute("display", "none"));
        }

        selectedCut = null;
        selectedBubble = null;
        selectedNarration = null;
        selectedMemo = null;
        updateSidePanel();

        if (mode === "pen" && penBtn) penBtn.classList.add("active");
        if (mode === "eraser" && eraserBtn) eraserBtn.classList.add("active");

        if (sizePopover) sizePopover.classList.remove("disabled");
    }

    const sizeInput = document.getElementById("penSize");
    const sizeLabel = document.getElementById("penSizeValueLabel");
    const sizeLabelText = document.getElementById("penSizePopoverLabelText");
    const currentValue = mode === "eraser" ? eraserSizeValue : penSizeValue;

    if (sizeInput) sizeInput.value = currentValue;
    if (sizeLabel) sizeLabel.textContent = currentValue;
    if (sizeLabelText) sizeLabelText.textContent = mode === "eraser" ? "지우개 굵기" : "펜 굵기";
}

function saveDrawingHistory() {
    const activeCanvas = getActiveDrawingCanvas();
    if (!activeCanvas) return;
    drawingHistory.push({ layerId: getActiveLayer().id, dataUrl: activeCanvas.toDataURL() });
    drawingRedoHistory = [];
    markDirty(); // 드로잉 편집 → 미저장 표시
}

function undoDrawing() {
    if (drawingHistory.length === 0) return;

    const activeCanvas = getActiveDrawingCanvas();
    const activeCtx = getActiveDrawingCtx();
    if (!activeCanvas) return;

    drawingRedoHistory.push({ layerId: getActiveLayer().id, dataUrl: activeCanvas.toDataURL() });

    const prev = drawingHistory.pop();
    // 레이어 ID가 다르면 해당 레이어를 찾아서 복원
    const targetLayer = drawingLayers.find(l => l.id === prev.layerId) || getActiveLayer();

    const img = new Image();
    img.onload = () => {
        targetLayer.ctx.save();
        targetLayer.ctx.globalCompositeOperation = "source-over";
        targetLayer.ctx.clearRect(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);
        targetLayer.ctx.drawImage(img, 0, 0);
        targetLayer.ctx.restore();

        saveCurrentDrawing();
        autoSave();
    };
    img.src = prev.dataUrl;
}

function redoDrawing() {
    if (drawingRedoHistory.length === 0) return;

    const activeCanvas = getActiveDrawingCanvas();
    if (!activeCanvas) return;

    drawingHistory.push({ layerId: getActiveLayer().id, dataUrl: activeCanvas.toDataURL() });

    const next = drawingRedoHistory.pop();
    const targetLayer = drawingLayers.find(l => l.id === next.layerId) || getActiveLayer();

    const img = new Image();
    img.onload = () => {
        targetLayer.ctx.save();
        targetLayer.ctx.globalCompositeOperation = "source-over";
        targetLayer.ctx.clearRect(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);
        targetLayer.ctx.drawImage(img, 0, 0);
        targetLayer.ctx.restore();

        saveCurrentDrawing();
        autoSave();
    };
    img.src = next.dataUrl;
}

let cachedDrawingRect = null;

/* =========================
   선 부드러움 설정
   - 점들 사이를 직선으로 잇지 않고, 중점 보간 기반 베지어 곡선으로 이어서
     손떨림이나 빠른 움직임에서 생기는 각짐 없이 매끄러운 선을 만든다.
========================= */
const STROKE_SMOOTHING = 0.86; // 0~1, 클수록 더 부드러운 곡선

let strokePoints = []; // 현재 획의 점들: { x, y }

function strokeSegment(p0, p1, width) {
    const ctx = getActiveDrawingCtx();
    if (!ctx) return;
    ctx.lineWidth = width;
    ctx.beginPath();
    ctx.moveTo(p0.x, p0.y);
    ctx.lineTo(p1.x, p1.y);
    ctx.stroke();
}

function setDrawingCompositeForMode() {
    const ctx = getActiveDrawingCtx();
    if (!ctx) return;
    if (drawingMode === "pen") {
        ctx.globalCompositeOperation = "source-over";
        ctx.strokeStyle = "black";
    }
    if (drawingMode === "eraser") {
        ctx.globalCompositeOperation = "destination-out";
    }
}

function currentDrawingWidth() {
    return drawingMode === "eraser" ? eraserSizeValue : penSizeValue;
}

function startDrawing(e) {
    if (drawingMode === "select") return;

    const activeCanvas = getActiveDrawingCanvas();
    const activeCtx = getActiveDrawingCtx();
    if (!activeCanvas || !activeCtx) return;

    // saveDrawingHistory는 stroke 끝(stopDrawing)에서 호출 — 시작 시 toDataURL 제거
    isDrawing = true;

    if (activeCanvas.setPointerCapture) {
        try { activeCanvas.setPointerCapture(e.pointerId); } catch (err) {}
    }

    cachedDrawingRect = activeCanvas.getBoundingClientRect();
    const scaleX = activeCanvas.width / cachedDrawingRect.width;
    const scaleY = activeCanvas.height / cachedDrawingRect.height;

    const x = (e.clientX - cachedDrawingRect.left) * scaleX;
    const y = (e.clientY - cachedDrawingRect.top) * scaleY;

    strokePoints = [{ x, y }];
    lastX = x;
    lastY = y;

    activeCtx.lineCap = "round";
    activeCtx.lineJoin = "round";
    setDrawingCompositeForMode();
}

let drawRafId = null;
let pendingPoints = []; // RAF 대기 중인 포인트 큐

function draw(e) {
    if (!isDrawing) return;

    const activeCanvas = getActiveDrawingCanvas();
    if (!activeCanvas) return;

    const rect = cachedDrawingRect || activeCanvas.getBoundingClientRect();
    const scaleX = activeCanvas.width / rect.width;
    const scaleY = activeCanvas.height / rect.height;

    // coalesced events를 즉시 큐에 쌓음 (RAF 안에선 이미 소멸)
    const events = (typeof e.getCoalescedEvents === "function" && e.getCoalescedEvents().length)
        ? e.getCoalescedEvents()
        : [e];

    events.forEach(pe => {
        pendingPoints.push({
            x: (pe.clientX - rect.left) * scaleX,
            y: (pe.clientY - rect.top) * scaleY
        });
    });

    // 이미 RAF 예약됐으면 큐에만 쌓고 종료 — 다음 프레임에 한꺼번에 처리
    if (drawRafId) return;

    drawRafId = requestAnimationFrame(() => {
        drawRafId = null;
        if (!isDrawing || pendingPoints.length === 0) {
            pendingPoints = [];
            return;
        }

        const activeCtx = getActiveDrawingCtx();
        if (!activeCtx) { pendingPoints = []; return; }

        setDrawingCompositeForMode();
        const width = currentDrawingWidth();
        activeCtx.lineWidth = width;

        pendingPoints.forEach(pt => {
            const newPoint = pt;
            strokePoints.push(newPoint);

            if (strokePoints.length < 3) {
                const prev = strokePoints[strokePoints.length - 2];
                if (prev) strokeSegment(prev, newPoint, width);
            } else {
                const p0 = strokePoints[strokePoints.length - 3];
                const p1 = strokePoints[strokePoints.length - 2];
                const p2 = strokePoints[strokePoints.length - 1];

                const midA = { x: (p0.x + p1.x) / 2, y: (p0.y + p1.y) / 2 };
                const midB = { x: (p1.x + p2.x) / 2, y: (p1.y + p2.y) / 2 };

                const ctrlX = midA.x + (p1.x - midA.x) * STROKE_SMOOTHING;
                const ctrlY = midA.y + (p1.y - midA.y) * STROKE_SMOOTHING;

                activeCtx.beginPath();
                activeCtx.moveTo(midA.x, midA.y);
                activeCtx.quadraticCurveTo(ctrlX, ctrlY, midB.x, midB.y);
                activeCtx.stroke();
            }

            lastX = pt.x;
            lastY = pt.y;
        });

        pendingPoints = [];

        if (strokePoints.length > 8) {
            strokePoints = strokePoints.slice(-8);
        }
    });
}

let saveDrawingTimer = null;

function stopDrawing(e) {
    if (!isDrawing) return;
    isDrawing = false;

    // 대기 중인 RAF 취소 후 남은 포인트 즉시 처리
    if (drawRafId) {
        cancelAnimationFrame(drawRafId);
        drawRafId = null;
    }
    if (pendingPoints.length > 0) {
        const activeCtx = getActiveDrawingCtx();
        if (activeCtx) {
            setDrawingCompositeForMode();
            const width = currentDrawingWidth();
            activeCtx.lineWidth = width;
            pendingPoints.forEach(pt => {
                strokePoints.push(pt);
                if (strokePoints.length >= 3) {
                    const p0 = strokePoints[strokePoints.length - 3];
                    const p1 = strokePoints[strokePoints.length - 2];
                    const p2 = strokePoints[strokePoints.length - 1];
                    const midA = { x: (p0.x + p1.x) / 2, y: (p0.y + p1.y) / 2 };
                    const midB = { x: (p1.x + p2.x) / 2, y: (p1.y + p2.y) / 2 };
                    const ctrlX = midA.x + (p1.x - midA.x) * STROKE_SMOOTHING;
                    const ctrlY = midA.y + (p1.y - midA.y) * STROKE_SMOOTHING;
                    activeCtx.beginPath();
                    activeCtx.moveTo(midA.x, midA.y);
                    activeCtx.quadraticCurveTo(ctrlX, ctrlY, midB.x, midB.y);
                    activeCtx.stroke();
                }
            });
        }
        pendingPoints = [];
    }

    cachedDrawingRect = null;
    strokePoints = [];

    const activeCanvas = getActiveDrawingCanvas();
    if (e && activeCanvas && activeCanvas.releasePointerCapture) {
        try { activeCanvas.releasePointerCapture(e.pointerId); } catch (err) {}
    }

    saveDrawingHistory();

    clearTimeout(saveDrawingTimer);
    saveDrawingTimer = setTimeout(() => {
        saveCurrentDrawing();
        autoSave();
    }, 400);
}

function setupEraserCursor() {
    if (document.getElementById("eraserCursor")) return;

    eraserCursor = document.createElement("div");
    eraserCursor.id = "eraserCursor";
    document.body.appendChild(eraserCursor);
}

function updateEraserCursor(e) {
    if (!eraserCursor) return;

    if (drawingMode !== "eraser") {
        eraserCursor.style.display = "none";
        return;
    }

    const size = eraserSizeValue * currentScale;

    eraserCursor.style.display = "block";
    eraserCursor.style.width = `${size}px`;
    eraserCursor.style.height = `${size}px`;
    eraserCursor.style.left = `${e.clientX - size / 2}px`;
    eraserCursor.style.top = `${e.clientY - size / 2}px`;
}

/* =========================
   출력
========================= */

function drawCenteredText(ctx, text, x, y, fontSize, fontFamily) {
    const lines = (text || "").split("\n");

    ctx.fillStyle = "black";
    ctx.font = `${fontSize}px ${getTextFontFamily(fontFamily)}`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";

    const lineHeight = fontSize + 4;
    const startY = y - ((lines.length - 1) * lineHeight) / 2;

    lines.forEach((line, index) => {
        ctx.fillText(line, x, startY + index * lineHeight);
    });
}

function renderPageToCanvas(pageIndex, drawingImage) {
    const exportCanvas = document.createElement("canvas");
    exportCanvas.width = CANVAS_WIDTH;
    exportCanvas.height = CANVAS_HEIGHT;

    const ctx = exportCanvas.getContext("2d");

    ctx.fillStyle = "white";
    ctx.fillRect(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);

    // 드로잉(손그림)은 항상 컷/말풍선/이름표보다 먼저 그려서 맨 아래 레이어가 되게 한다.
    // (작업 화면에서는 z-index로 이 순서를 보장하지만, PNG/미리보기는 별도로
    // 합성하는 로직이라 여기서도 같은 순서를 지켜야 이름표가 그림에 가려지지 않는다.)
    if (drawingImage) {
        ctx.drawImage(drawingImage, 0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);
    }

    const pageCuts = pages[pageIndex].cuts || [];

    pageCuts.forEach(cut => {
        if (!cut.openCut) {
            ctx.strokeStyle = "black";
            ctx.lineWidth = cutStrokeWidth;
            ctx.beginPath();

            cut.points.forEach((p, i) => {
                if (i === 0) ctx.moveTo(p.x, p.y);
                else ctx.lineTo(p.x, p.y);
            });

            ctx.closePath();
            ctx.stroke();
        }

        const b = getBounds(cut.points);

        if (showCutNumbers) {
            const numberPosition = getCutNumberPosition(cut);

            ctx.fillStyle = "black";
            ctx.font = "bold 27px sans-serif";
            ctx.fillText(
                pageCuts.indexOf(cut) + 1,
                numberPosition.x,
                numberPosition.y
            );
        }

        const layeredItems = [
            ...(cut.bubbles || []).map(item => ({ type: "bubble", item })),
            ...(cut.narrations || []).map(item => ({ type: "narration", item })),
            ...getCutMemos(cut).map(item => ({ type: "memo", item }))
        ].sort((a, b) => {
            const la = a.type === "bubble" && a.item.overlap ? 1e9 + ensureLayer(a.item) : ensureLayer(a.item);
            const lb = b.type === "bubble" && b.item.overlap ? 1e9 + ensureLayer(b.item) : ensureLayer(b.item);
            return la - lb;
        });

        layeredItems.forEach(({ type, item }) => {
            if (type === "bubble") {
                ctx.fillStyle = "white";
                // overlap: fill=white로 아래 선 덮고, stroke=black으로 자기 선 그림
                ctx.strokeStyle = "black";
                ctx.lineWidth = dialogueStrokeWidth;

                ctx.beginPath();
                ctx.ellipse(item.x, item.y, item.rx, item.ry, 0, 0, Math.PI * 2);
                ctx.fill();
                ctx.stroke();

                drawCenteredText(ctx, item.text, item.x, item.y, bubbleFontSize, bubbleFontFamily);
                return;
            }

            if (type === "narration") {
                ctx.fillStyle = "white";
                ctx.strokeStyle = "black";
                ctx.lineWidth = dialogueStrokeWidth;

                ctx.fillRect(item.x, item.y, item.w, item.h);
                ctx.strokeRect(item.x, item.y, item.w, item.h);

                drawCenteredText(ctx, item.text, item.x + item.w / 2, item.y + item.h / 2, narrationFontSize, narrationFontFamily);
                return;
            }

            if (type === "memo") {
                if (!item.text || !item.text.trim()) return;

                ctx.fillStyle = "#1f6fff";
                ctx.font = `600 ${memoFontSize}px sans-serif`;
                ctx.textAlign = "left";
                ctx.textBaseline = "alphabetic";

                item.text.split("\n").forEach((line, index) => {
                    ctx.fillText(line, item.x, item.y + index * (memoFontSize + 5));
                });
            }
        });
    });

    drawCharacterTagsOnCanvas(ctx, pages[pageIndex].characterTags || []);

    return exportCanvas;
}

function loadDrawingImage(dataUrl) {
    return new Promise(resolve => {
        if (!dataUrl) {
            resolve(null);
            return;
        }

        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = () => resolve(null);
        img.src = dataUrl;
    });
}

function drawCharacterTagsOnCanvas(ctx, tags) {
    tags.forEach(tag => {
        const fontSize = 15;
        const paddingX = 10;
        const paddingY = 5;
        const leftBorderW = 5; // 왼쪽 굵은 테두리 너비

        ctx.font = `700 ${fontSize}px "Malgun Gothic", "맑은 고딕", "Noto Sans KR", sans-serif`;
        const textWidth = ctx.measureText(tag.name).width;

        const width = leftBorderW + paddingX + textWidth + paddingX;
        const height = fontSize + paddingY * 2;
        const radius = 5;

        const left = tag.x;
        const top = tag.y;

        ctx.save();

        // 둥근 사각형 흰 배경
        ctx.beginPath();
        ctx.moveTo(left + radius, top);
        ctx.arcTo(left + width, top, left + width, top + height, radius);
        ctx.arcTo(left + width, top + height, left, top + height, radius);
        ctx.arcTo(left, top + height, left, top, radius);
        ctx.arcTo(left, top, left + width, top, radius);
        ctx.closePath();
        ctx.fillStyle = "rgba(255,255,255,0.95)";
        ctx.fill();
        ctx.lineWidth = 1;
        ctx.strokeStyle = "rgba(0,0,0,0.15)";
        ctx.stroke();

        // 왼쪽 굵은 컬러 테두리 (전체 높이, 둥근 왼쪽)
        ctx.beginPath();
        ctx.moveTo(left + radius, top);
        ctx.arcTo(left, top, left, top + height, radius);
        ctx.arcTo(left, top + height, left + leftBorderW, top + height, 0);
        ctx.lineTo(left + leftBorderW, top);
        ctx.closePath();
        ctx.fillStyle = tag.color;
        ctx.fill();

        // 이름 텍스트
        ctx.fillStyle = "#23251d";
        ctx.textAlign = "left";
        ctx.textBaseline = "middle";
        ctx.fillText(tag.name, left + leftBorderW + paddingX, top + height / 2 + 1);
        ctx.restore();
    });
}

function exportPNG() {
    saveCurrentPage();

    const composited = compositeVisibleLayers();
    const exportCanvas = renderPageToCanvas(currentPageIndex, composited);

    const link = document.createElement("a");
    link.download = `${getSafeProjectTitle()}_${currentPageIndex + 1}P.png`;
    link.href = exportCanvas.toDataURL("image/png");
    link.click();
}

/* =========================
   콘티 미리보기 (세로 스크롤 전체보기)
   - 풀 해상도(2000x25000)는 페이지 수가 많아지면 미리보기에 너무 무거우므로,
     미리보기 전용으로 축소된 캔버스에 처음부터 그려서 가볍게 만든다.
   - 모든 페이지를 한꺼번에 기다리지 않고, 한 페이지씩 그려지는 대로 화면에 추가한다.
========================= */

const PREVIEW_MAX_WIDTH = 700;

async function renderPageToPreviewCanvas(pageIndex) {
    const scale = PREVIEW_MAX_WIDTH / CANVAS_WIDTH;
    const previewCanvas = document.createElement("canvas");
    previewCanvas.width = Math.round(CANVAS_WIDTH * scale);
    previewCanvas.height = Math.round(CANVAS_HEIGHT * scale);

    const ctx = previewCanvas.getContext("2d");
    ctx.fillStyle = "white";
    ctx.fillRect(0, 0, previewCanvas.width, previewCanvas.height);
    ctx.scale(scale, scale);

    const pageData = pages[pageIndex];

    // 현재 페이지면 화면의 레이어 캔버스를 직접 합성 (저장 없이도 최신 상태 반영)
    let drawingImage;
    if (pageIndex === currentPageIndex && drawingLayers.length > 0) {
        drawingImage = compositeVisibleLayers();
    } else {
        // 다른 페이지는 저장된 레이어 데이터로 합성
        const layerDefs = pageData ? (pageData.drawingLayers || []) : [];
        drawingImage = await compositeLayerDataUrls(layerDefs);
    }

    const fullCanvas = renderPageToCanvas(pageIndex, drawingImage);
    ctx.drawImage(fullCanvas, 0, 0, CANVAS_WIDTH, CANVAS_HEIGHT, 0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);

    return previewCanvas;
}

// 저장된 레이어 dataUrl 배열을 합성해 하나의 캔버스로 만드는 비동기 함수
async function compositeLayerDataUrls(layerDefs) {
    if (!layerDefs || layerDefs.length === 0) return null;
    const offscreen = document.createElement("canvas");
    offscreen.width = CANVAS_WIDTH;
    offscreen.height = CANVAS_HEIGHT;
    const ctx = offscreen.getContext("2d");
    for (const def of layerDefs) {
        if (!def.visible || !def.dataUrl) continue;
        const img = await loadDrawingImage(def.dataUrl);
        if (!img) continue;
        ctx.save();
        ctx.globalAlpha = (def.opacity !== undefined) ? def.opacity : 1;
        ctx.drawImage(img, 0, 0);
        ctx.restore();
    }
    return offscreen;
}

let previewToken = 0;

async function openBookPreview() {
    saveCurrentPage();

    const overlay = document.getElementById("previewOverlay");
    const book = document.getElementById("previewBook");
    const status = document.getElementById("previewStatus");
    if (!overlay || !book) return;

    const myToken = ++previewToken;

    overlay.style.display = "block";
    book.innerHTML = "";
    if (status) status.textContent = `0 / ${pages.length} 페이지 그리는 중...`;

    for (let i = 0; i < pages.length; i++) {
        if (myToken !== previewToken) return; // 미리보기가 닫혔거나 다시 열렸으면 중단

        const previewCanvas = await renderPageToPreviewCanvas(i);

        if (myToken !== previewToken) return;

        const pageEl = document.createElement("div");
        pageEl.className = "previewPage";

        const label = document.createElement("div");
        label.className = "previewPageLabel";
        label.textContent = `${i + 1}p`;

        const img = document.createElement("img");
        img.src = previewCanvas.toDataURL("image/png");
        img.alt = `${i + 1}페이지`;

        pageEl.appendChild(label);
        pageEl.appendChild(img);
        book.appendChild(pageEl);

        if (status) status.textContent = `${i + 1} / ${pages.length} 페이지 그리는 중...`;
    }

    if (myToken === previewToken && status) {
        status.textContent = `${pages.length}페이지`;
    }
}

function closeBookPreview() {
    previewToken++; // 진행 중인 렌더링 루프를 멈춤

    const overlay = document.getElementById("previewOverlay");
    if (overlay) overlay.style.display = "none";
}

on("previewBtn", "click", openBookPreview);
on("closePreviewBtn", "click", closeBookPreview);

document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;

    const overlay = document.getElementById("previewOverlay");
    if (overlay && overlay.style.display === "block") {
        closeBookPreview();
    }
});

const previewOverlayEl = document.getElementById("previewOverlay");
if (previewOverlayEl) {
    previewOverlayEl.addEventListener("click", (e) => {
        if (e.target === previewOverlayEl) closeBookPreview();
    });
}

async function renderPageToBlob(pageIndex) {
    let drawingImage;
    if (pageIndex === currentPageIndex && drawingLayers.length > 0) {
        drawingImage = compositeVisibleLayers();
    } else {
        const layerDefs = pages[pageIndex] ? (pages[pageIndex].drawingLayers || []) : [];
        drawingImage = await compositeLayerDataUrls(layerDefs);
    }
    const exportCanvas = renderPageToCanvas(pageIndex, drawingImage);

    return new Promise(resolve => {
        exportCanvas.toBlob(blob => {
            resolve(blob);
        }, "image/png");
    });
}

async function exportProjectZip() {
    saveToRecentProjects();

    if (typeof JSZip === "undefined") {
        alert("ZIP 저장 기능을 불러오지 못했습니다. index.html의 JSZip 스크립트를 확인해주세요.");
        return;
    }

    saveCurrentPage();

    const zip = new JSZip();

    for (let i = 0; i < pages.length; i++) {
        const blob = await renderPageToBlob(i);

        zip.file(
            `${String(i + 1).padStart(3, "0")}.png`,
            blob
        );
    }

    const content = await zip.generateAsync({ type: "blob" });

    const link = document.createElement("a");
    const url = URL.createObjectURL(content);

    link.href = url;
    link.download = `${getSafeProjectTitle()}.zip`;

    document.body.appendChild(link);
    link.click();
    link.remove();

    URL.revokeObjectURL(url);
}

function autoWrapText(text, maxLength) {
    return text
        .split("\n")
        .map(line => {
            let result = "";

            for (let i = 0; i < line.length; i += maxLength) {
                result += line.slice(i, i + maxLength);

                if (i + maxLength < line.length) {
                    result += "\n";
                }
            }

            return result;
        })
        .join("\n");
}

/* =========================
   메뉴
========================= */

function showPageContextMenu(e, index) {
    e.preventDefault();
    e.stopPropagation();

    contextPageIndex = index;

    const rect = canvas.getBoundingClientRect();
    const isOnCanvas =
        e.clientX >= rect.left &&
        e.clientX <= rect.right &&
        e.clientY >= rect.top &&
        e.clientY <= rect.bottom;

    if (isOnCanvas && index === currentPageIndex) {
        contextCutPoint = {
            x: Math.max(0, Math.min(CANVAS_WIDTH - 1400, (e.clientX - rect.left) / currentScale)),
            y: Math.max(0, Math.min(CANVAS_HEIGHT - 900, (e.clientY - rect.top) / currentScale))
        };
    } else {
        contextCutPoint = null;
    }

    const menu = document.getElementById("pageContextMenu");
    if (!menu) return;

    menu.style.display = "block";
    menu.style.left = `${e.clientX}px`;
    menu.style.top = `${e.clientY}px`;
}

function hidePageContextMenu() {
    const menu = document.getElementById("pageContextMenu");
    if (menu) menu.style.display = "none";
}

canvas.addEventListener("contextmenu", (e) => {
    const cutElement = e.target.closest && e.target.closest(".polygonCut");

    if (cutElement) return;

    hideCutContextMenu();
    showPageContextMenu(e, currentPageIndex);
}, true);

function showCutContextMenu(e) {
    const menu = document.getElementById("cutContextMenu");
    if (!menu) return;

    const openCutBtn = document.getElementById("contextToggleOpenCutBtn");
    if (openCutBtn && selectedCut) {
        openCutBtn.textContent = selectedCut.openCut ? "일반컷으로 전환" : "오픈컷으로 전환";
    }

    const hasLayerItem = !!getSelectedLayerItem();
    const bringToFrontBtn = document.getElementById("contextBringToFrontBtn");

    if (bringToFrontBtn) bringToFrontBtn.disabled = !hasLayerItem;

    menu.style.display = "block";
    menu.style.left = `${e.clientX}px`;
    menu.style.top = `${e.clientY}px`;
}

function hideCutContextMenu() {
    const menu = document.getElementById("cutContextMenu");
    if (menu) menu.style.display = "none";
}

function hideSaveMenu() {
    const menu = document.getElementById("saveMenu");
    if (menu) menu.style.display = "none";
}

function openHelp() {
    const overlay = document.getElementById("helpOverlay");
    if (overlay) overlay.style.display = "flex";
}

function closeHelp() {
    const overlay = document.getElementById("helpOverlay");
    if (overlay) overlay.style.display = "none";
}

function toggleProjectMenu() {
    const menu = document.getElementById("projectMenu");

    if (!menu) return;

    if (menu.style.display === "block") {
        hideProjectMenu();
    } else {
        showProjectMenu();
    }
}

function showProjectMenu() {
    const btn = document.getElementById("projectMenuBtn");
    const menu = document.getElementById("projectMenu");

    if (!btn || !menu) return;

    const rect = btn.getBoundingClientRect();

    menu.style.left = `${rect.left}px`;
    menu.style.top = `${rect.bottom + 4}px`;
    menu.style.display = "block";

    renderRecentProjectsMenu();
}

function hideProjectMenu() {
    const menu = document.getElementById("projectMenu");

    if (menu) {
        menu.style.display = "none";
    }
}

async function renderRecentProjectsMenu() {
    const list = document.getElementById("recentProjectsList");
    if (!list) return;

    list.innerHTML = "";

    const newProjectBtn = document.createElement("button");

    newProjectBtn.className = "recentProjectItem";
    newProjectBtn.textContent = "+ 새 콘티 만들기";

    newProjectBtn.addEventListener("click", () => {
        createNewProject();
        hideProjectMenu();
    });

    list.appendChild(newProjectBtn);

    const recent = (await idbGet(RECENT_PROJECTS_KEY)) || [];

    if (recent.length === 0) {
        const empty = document.createElement("div");
        empty.className = "recentProjectEmpty";
        empty.textContent = "최근 콘티가 없습니다.";
        list.appendChild(empty);
        return;
    }

    recent.forEach((item, index) => {
        const row = document.createElement("div");
        row.className = "recentProjectRow";

        const btn = document.createElement("button");
        btn.className = "recentProjectItem recentProjectOpenBtn";
        btn.innerHTML = `
            <strong>${item.title}</strong><br>
            <small>${item.savedAt}</small>
        `;

        btn.addEventListener("click", () => {
            loadRecentProject(index);
            hideProjectMenu();
        });

        const deleteBtn = document.createElement("button");
        deleteBtn.className = "recentProjectDeleteBtn";
        deleteBtn.type = "button";
        deleteBtn.textContent = "삭제";
        deleteBtn.title = "최근 목록에서 삭제";

        deleteBtn.addEventListener("click", (e) => {
            e.preventDefault();
            e.stopPropagation();
            deleteRecentProject(index);
        });

        row.appendChild(btn);
        row.appendChild(deleteBtn);
        list.appendChild(row);
    });
}

async function createNewProject() {
    const ok = confirm(
        "현재 작업을 저장하고 새 콘티를 만들까요?"
    );

    if (!ok) return;

    // 현재 프로젝트 먼저 저장
    await saveToRecentProjects();
    await autoSave(true);
    markSaved();

    // 새 프로젝트 ID 발급
    projectId = generateProjectId();

    // 제목 넘버링: "새콘티1"부터 시작, 이미 쓰인 번호 건너뛰고 가장 작은 빈 번호 사용
    const recent = (await idbGet(RECENT_PROJECTS_KEY)) || [];
    const existingTitles = new Set(recent.map(p => p.title));
    let newTitle = "새콘티1";
    let counter = 1;
    while (existingTitles.has(newTitle)) {
        counter++;
        newTitle = `새콘티${counter}`;
    }
    projectTitle = newTitle;

    projectMemo = "";
    cutStrokeWidth = 6;
    dialogueStrokeWidth = 4;
    bubbleFontSize = 42;
    narrationFontSize = 42;
    bubbleFontFamily = "dotum";
    narrationFontFamily = "batang";
    memoFontSize = 44;
    showCutNumbers = false;
    showGuides = true;
    bindingDirection = "ltr";
    syncCutSettingInputs();

    pages = [createEmptyPage()];

    currentPageIndex = 0;
    cuts = pages[0].cuts;

    characters = [];
    selectedCharacterTag = null;

    selectedCut = null;
    selectedBubble = null;
    selectedNarration = null;

    if (projectTitleInput) {
        projectTitleInput.value = projectTitle;
    }

    const memoPanelInput = document.getElementById("memoPanelInput");
    if (memoPanelInput) {
        memoPanelInput.value = "";
    }

    loadCurrentPage();
    renderCharacterList();
    autoSave();
}

function saveCurrentMemo() {
    const memoPanelInput = document.getElementById("memoPanelInput");

    if (memoPanelInput) {
        projectMemo = memoPanelInput.value;
    }
}

async function deleteRecentProject(index) {
    const recent = (await idbGet(RECENT_PROJECTS_KEY)) || [];

    const item = recent[index];
    if (!item) return;

    const ok = confirm(`'${item.title}'을 최근 목록에서 삭제할까요?`);
    if (!ok) return;

    recent.splice(index, 1);
    await idbSet(RECENT_PROJECTS_KEY, recent);
    renderRecentProjectsMenu();
}

async function loadRecentProject(index) {

    saveCurrentMemo();

    if (hasUnsavedChanges) {
        const result = confirm(
            "현재 프로젝트에 저장되지 않은 변경사항이 있습니다.\n계속 불러올까요?"
        );

        if (!result) return;
    }

    const recent = (await idbGet(RECENT_PROJECTS_KEY)) || [];

    const item = recent[index];
    if (!item) return;

    await loadProjectData(item.data);
    await autoSave(true);
    markAutoSaved(); // 불러오기 완료 = 저장된 상태
}

/* =========================
   줌 (실제크기 / 축소맞춤)
   - 웹툰 캔버스(2000x25000)는 화면보다 훨씬 크기 때문에
     '축소맞춤'은 viewport 너비에 맞춰 캔버스 전체를 transform: scale() 한다.
   - 모든 포인터 좌표 계산(컷 이동/리사이즈/드로잉)은 currentScale로 나눠
     캔버스 내부 좌표계로 환산한다.
========================= */

let zoomMode = "fit";
let currentScale = 1;

function applyZoom() {
    const viewport = document.getElementById("pageCanvasViewport");
    const fitBtn = document.getElementById("zoomFitBtn");
    const actualBtn = document.getElementById("zoomActualBtn");

    if (!viewport || !canvas) return;

    cachedDrawingRect = null; // 줌 비율이 바뀌면 캐시된 캔버스 위치/크기도 무효화

    if (zoomMode === "fit") {
        // 가로: 뷰포트 너비에 캔버스 너비가 들어오는 비율
        const scaleByWidth = (viewport.clientWidth - 4) / CANVAS_WIDTH;
        // 세로: 뷰포트 높이에 한 페이지(CANVAS_HEIGHT)가 들어오는 비율
        const scaleByHeight = (viewport.clientHeight - 4) / CANVAS_HEIGHT;
        // 둘 중 작은 쪽으로 맞춰야 전체가 보임 (초과하면 스크롤 발생)
        const scale = Math.max(0.01, Math.min(scaleByWidth, scaleByHeight));

        currentScale = scale;
        canvas.style.transform = `scale(${scale})`;
        canvas.style.transformOrigin = "top left";

        const spacer = ensureZoomSpacer(viewport);
        spacer.style.width = `${CANVAS_WIDTH * scale}px`;
        spacer.style.height = `${CANVAS_HEIGHT * scale}px`;

        if (fitBtn) fitBtn.classList.add("active");
        if (actualBtn) actualBtn.classList.remove("active");
    } else {
        currentScale = 1;
        canvas.style.transform = "scale(1)";
        canvas.style.transformOrigin = "top left";

        const spacer = ensureZoomSpacer(viewport);
        spacer.style.width = `${CANVAS_WIDTH}px`;
        spacer.style.height = `${CANVAS_HEIGHT}px`;

        if (fitBtn) fitBtn.classList.remove("active");
        if (actualBtn) actualBtn.classList.add("active");
    }
}

function ensureZoomSpacer(viewport) {
    let spacer = document.getElementById("zoomSpacer");

    if (!spacer) {
        spacer = document.createElement("div");
        spacer.id = "zoomSpacer";
        spacer.style.position = "relative";
        spacer.appendChild(canvas);
        viewport.appendChild(spacer);
    }

    return spacer;
}

function setZoomMode(mode) {
    if (zoomMode === mode) return;
    zoomMode = mode;
    applyZoom();
}

window.addEventListener("resize", () => {
    if (zoomMode === "fit") applyZoom();
});

on("zoomFitBtn", "click", () => setZoomMode("fit"));
on("zoomActualBtn", "click", () => setZoomMode("actual"));

/* =========================
   이벤트 연결
========================= */

if (projectTitleInput) {
    projectTitleInput.addEventListener("input", () => {
        projectTitle = projectTitleInput.value || "제목";
        markDirty();
        autoSave();
    });
}

on("addCutBtn", "click", () => {
    const { x, y } = getViewportCenterInCanvas();
    const hw = 336, hh = 216; // 기본 컷 절반 크기
    const cx = clamp(x, 33 + hw, CANVAS_WIDTH - 33 - hw);
    const cy = clamp(y, 33 + hh, CANVAS_HEIGHT - 33 - hh);
    addDefaultCut(cx - hw, cy - hh);
});

on("addBubbleBtn", "click", () => {
    const cut = selectedCut || getOrCreateFreeCut();
    addBubbleToCut(cut);
});

on("addNarrationBtn", "click", () => {
    const cut = selectedCut || getOrCreateFreeCut();
    addNarrationToCut(cut);
});

on("addMemoBtn", "click", () => {
    const cut = selectedCut || getOrCreateFreeCut();
    addMemoToCut(cut);
});

on("bringToFrontBtn", "click", () => bringSelectedToFront());

on("bubbleOverlapToggle", "change", () => {
    if (!selectedBubble) return;
    const toggle = document.getElementById("bubbleOverlapToggle");
    selectedBubble.overlap = toggle ? toggle.checked : false;
    updateAll();
    autoSave();
});

function toggleCharacterPanel(forceShow) {
    const panel = document.getElementById("characterPanel");
    const toggleBtn = document.getElementById("characterPanelToggleBtn");
    if (!panel) return;

    const shouldShow = typeof forceShow === "boolean" ? forceShow : !panel.classList.contains("visible");

    panel.classList.toggle("visible", shouldShow);
    if (toggleBtn) toggleBtn.classList.toggle("active", shouldShow);
}

on("characterPanelToggleBtn", "click", () => toggleCharacterPanel());
on("closeCharacterPanelBtn", "click", () => toggleCharacterPanel(false));

function handleAddCharacterFromInputs() {
    const nameInput = document.getElementById("characterNameInput");
    const colorInput = document.getElementById("characterColorInput");
    if (!nameInput) return;

    addCharacter(nameInput.value, colorInput ? colorInput.value : "#f7a501");
    nameInput.value = "";
    nameInput.focus();
}

on("characterAddBtn", "click", handleAddCharacterFromInputs);
on("characterNameInput", "keydown", (e) => {
    if (e.key === "Enter") {
        e.preventDefault();
        handleAddCharacterFromInputs();
    }
});

on("addPageBtn", "click", () => {
    saveHistory();
    saveCurrentPage();
    pages.push(createEmptyPage());
    currentPageIndex = pages.length - 1;
    loadCurrentPage();
    autoSave();
});

on("deletePageBtn", "click", deletePage);

on("duplicatePageBtn", "click", () => {
    duplicatePage(currentPageIndex);
});

on("snapToggleBtn", "click", () => {
    snapEnabled = !snapEnabled;
    const btn = document.getElementById("snapToggleBtn");
    if (btn) btn.classList.toggle("active", snapEnabled);
});

on("cutSettingsToggleBtn", "click", () => {
    const panel = document.getElementById("cutSettingsPanel");
    const btn = document.getElementById("cutSettingsToggleBtn");
    if (!panel || !btn) return;

    const isCollapsed = panel.classList.toggle("collapsed");
    btn.setAttribute("aria-expanded", isCollapsed ? "false" : "true");
});

on("cutStrokeWidthInput", "change", updateCutSettingsFromInputs);
on("cutStrokeWidthInput", "input", updateCutSettingsFromInputs);
on("dialogueStrokeWidthInput", "change", updateCutSettingsFromInputs);
on("dialogueStrokeWidthInput", "input", updateCutSettingsFromInputs);
on("bubbleFontSizeInput", "change", updateCutSettingsFromInputs);
on("bubbleFontSizeInput", "input", updateCutSettingsFromInputs);
on("bubbleFontFamilyInput", "change", updateCutSettingsFromInputs);
on("narrationFontSizeInput", "change", updateCutSettingsFromInputs);
on("narrationFontSizeInput", "input", updateCutSettingsFromInputs);
on("narrationFontFamilyInput", "change", updateCutSettingsFromInputs);
on("memoFontSizeInput", "change", updateCutSettingsFromInputs);
on("memoFontSizeInput", "input", updateCutSettingsFromInputs);
on("showCutNumbersToggle", "change", updateCutSettingsFromInputs);

on("selectBtn", "click", () => setDrawingMode("select"));
on("penBtn", "click", () => setDrawingMode("pen"));
on("eraserBtn", "click", () => setDrawingMode("eraser"));

// 레이어 패널 토글
on("layerToggleBtn", "click", (e) => {
    e.stopPropagation();
    const panel = document.getElementById("layerPanel");
    if (!panel) return;
    const isOpen = panel.classList.toggle("open");
    document.getElementById("layerToggleBtn").classList.toggle("active", isOpen);
});

document.addEventListener("click", (e) => {
    const wrap = document.getElementById("layerBtnWrap");
    if (wrap && !wrap.contains(e.target)) {
        const panel = document.getElementById("layerPanel");
        if (panel) panel.classList.remove("open");
        const btn = document.getElementById("layerToggleBtn");
        if (btn) btn.classList.remove("active");
    }
});

on("penSize", "input", () => {
    const value = Number(document.getElementById("penSize").value);

    if (drawingMode === "pen") penSizeValue = value;
    if (drawingMode === "eraser") eraserSizeValue = value;

    const sizeLabel = document.getElementById("penSizeValueLabel");
    if (sizeLabel) sizeLabel.textContent = value;
});

on("saveMenuBtn", "click", (e) => {
    e.stopPropagation();

    const menu = document.getElementById("saveMenu");
    menu.style.display = "block";
    menu.style.left = `${e.clientX}px`;
    menu.style.top = `${e.clientY}px`;
});

/* 명시적 저장 (Ctrl+S) */
async function saveCurrentProject() {
    saveCurrentPage();
    await saveToRecentProjects();
    await autoSave(true);

    // 저장됨 칩 활성화, 2초 후 원래(중립) 상태로
    markSaved();
    clearTimeout(saveCurrentProject._timer);
    saveCurrentProject._timer = setTimeout(() => {
        markAutoSaved();
    }, 2000);
}

on("saveCurrentProjectBtn", "click", (e) => {
    e.stopPropagation();
    saveCurrentProject();
    hideSaveMenu();
});

on("saveCurrentPngBtn", "click", (e) => {
    e.stopPropagation();

    exportPNG();
    hideSaveMenu();
});

on("saveAllZipBtn", "click", (e) => {
    e.stopPropagation();

    exportProjectZip();
    hideSaveMenu();
});

on("saveProjectJsonBtn", "click", (e) => {
    e.stopPropagation();

    saveToRecentProjects();
    saveProjectFile();
    markSaved();

    hideSaveMenu();
});

on("loadFileBtn", "click", () => {
    const input = document.getElementById("loadFileInput");
    if (input) input.click();
});

on("loadFileInput", "change", loadProjectFile);

on("helpBtn", "click", (e) => {
    e.stopPropagation();
    openHelp();
});

on("closeHelpBtn", "click", closeHelp);

const helpOverlay = document.getElementById("helpOverlay");
if (helpOverlay) {
    helpOverlay.addEventListener("click", (e) => {
        if (e.target === helpOverlay) closeHelp();
    });
}

const memoPanelInput = document.getElementById("memoPanelInput");

if (memoPanelInput) {
    memoPanelInput.addEventListener("input", () => {
        projectMemo = memoPanelInput.value;
        autoSave();
    });
}

on("projectMenuBtn", "click", (e) => {
    e.stopPropagation();
    toggleProjectMenu();
});

on("contextDuplicatePageBtn", "click", (e) => {
    e.preventDefault();
    e.stopPropagation();

    if (contextPageIndex === null) return;

    duplicatePage(contextPageIndex);
    hidePageContextMenu();
});

on("contextAddCutBtn", "click", (e) => {
    e.preventDefault();
    e.stopPropagation();

    addCutFromPageContext();
    hidePageContextMenu();
});

on("contextDeletePageBtn", "click", (e) => {
    e.preventDefault();
    e.stopPropagation();

    if (contextPageIndex === null) return;

    saveCurrentPage();
    currentPageIndex = contextPageIndex;
    deletePage();

    hidePageContextMenu();
});

on("contextAddBubbleBtn", "click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    const cut = selectedCut || getOrCreateFreeCut();
    addBubbleToCut(cut);
    hideCutContextMenu();
});

on("contextAddNarrationBtn", "click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    const cut = selectedCut || getOrCreateFreeCut();
    addNarrationToCut(cut);
    hideCutContextMenu();
});

on("contextAddMemoBtn", "click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    const cut = selectedCut || getOrCreateFreeCut();
    addMemoToCut(cut);
    hideCutContextMenu();
});

on("contextBringToFrontBtn", "click", (e) => {
    e.preventDefault();
    e.stopPropagation();

    bringSelectedToFront();
    hideCutContextMenu();
});

on("contextToggleOpenCutBtn", "click", (e) => {
    e.preventDefault();
    e.stopPropagation();

    if (!selectedCut) return;

    toggleOpenCut(selectedCut);
    hideCutContextMenu();
});

dialogueInput.addEventListener("input", () => {
    if (!selectedBubble) return;

    const rawText = dialogueInput.value;
    selectedBubble.text = autoWrapText(rawText, 10);

    const lines = selectedBubble.text.split("\n");
    const longestLine = Math.max(...lines.map(line => line.length));

    selectedBubble.rx = Math.max(45, longestLine * bubbleFontSize * 0.5);
    selectedBubble.ry = Math.max(25, lines.length * (bubbleFontSize + 4) / 2 + 12);

    updateAll();
    markDirty();
    autoSave();
});

narrationInput.addEventListener("input", () => {
    if (!selectedNarration) return;

    selectedNarration.text = narrationInput.value;

    const lines = selectedNarration.text.split("\n");
    const longestLine = Math.max(...lines.map(line => line.length));

    selectedNarration.w = Math.max(90, longestLine * narrationFontSize);
    selectedNarration.h = Math.max(35, lines.length * (narrationFontSize + 8) + 18);

    updateAll();
    markDirty();
    autoSave();
});

memoInput.addEventListener("input", () => {
    if (!selectedCut || !selectedMemo) return;

    selectedMemo.text = memoInput.value;
    updateAll();
    markDirty();
    autoSave();
});

document.addEventListener("contextmenu", (e) => {
    if (!selectedCut) return;
    if (!(e.target.closest && e.target.closest(".polygonCut"))) return;

    e.preventDefault();
    e.stopPropagation();

    hidePageContextMenu();
    showCutContextMenu(e);
}, true);

document.addEventListener("click", () => {
    hideSaveMenu();
    hidePageContextMenu();
    hideProjectMenu();
    hideCutContextMenu();
});

canvas.addEventListener("pointerdown", (e) => {
    if (drawingMode !== "select") return;
    if (e.target !== canvas) return;

    clearSelection();
});

document.addEventListener("keydown", (e) => {
    const active = document.activeElement;

    if (
        active &&
        (
            active.tagName === "TEXTAREA" ||
            active.tagName === "INPUT"
        )
    ) {
        return;
    }

    if (e.key === "Escape") {
        closeHelp();
        return;
    }

    if (!e.ctrlKey && !e.metaKey && !e.altKey) {
        const key = e.key.toLowerCase();

        if (key === "p") {
            e.preventDefault();
            setDrawingMode("pen");
            return;
        }

        if (key === "e") {
            e.preventDefault();
            setDrawingMode("eraser");
            return;
        }

        if (key === "v") {
            e.preventDefault();
            setDrawingMode("select");
            return;
        }
    }

    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        e.stopPropagation();
        saveCurrentProject();
        return;
    }

    if (e.ctrlKey && e.key.toLowerCase() === "z") {
        e.preventDefault();

        if (drawingMode !== "select") {
            undoDrawing();
        } else {
            undo();
            autoSave();
        }
        return;
    }

    if (e.ctrlKey && e.key.toLowerCase() === "y") {
        e.preventDefault();

        if (drawingMode !== "select") {
            redoDrawing();
        } else {
            redo();
            autoSave();
        }
        return;
    }

    if (e.ctrlKey && e.key.toLowerCase() === "c") {
        e.preventDefault();

        if (selectedBubble) {
            bubbleClipboard = { ...selectedBubble };
            memoClipboard = null;
            return;
        }

        if (selectedMemo) {
            memoClipboard = { ...selectedMemo };
            bubbleClipboard = null;
            return;
        }

        if (!selectedCut) return;

        clipboard = {
            points: selectedCut.points.map(p => ({ x: p.x, y: p.y })),
            openCut: !!selectedCut.openCut,
            memo: "",
            memos: getCutMemos(selectedCut).map(m => ({ ...m })),
            bubbles: selectedCut.bubbles.map(b => ({ ...b })),
            narrations: selectedCut.narrations.map(n => ({ ...n }))
        };
        bubbleClipboard = null;
        memoClipboard = null;

        return;
    }

    if (e.ctrlKey && e.key.toLowerCase() === "v") {
        e.preventDefault();

        if (selectedCut && bubbleClipboard) {
            saveHistory();

            const newBubble = {
                ...bubbleClipboard,
                x: bubbleClipboard.x + 20,
                y: bubbleClipboard.y + 20
            };

            selectedCut.bubbles.push(newBubble);
            selectedBubble = newBubble;
            selectedNarration = null;
            selectedMemo = null;

            updateAll();
            updateSidePanel();
            autoSave();
            return;
        }

        if (selectedCut && memoClipboard) {
            saveHistory();

            const newMemo = {
                ...memoClipboard,
                x: memoClipboard.x + 20,
                y: memoClipboard.y + 20
            };

            getCutMemos(selectedCut).push(newMemo);
            selectedBubble = null;
            selectedNarration = null;
            selectedMemo = newMemo;

            updateAll();
            updateSidePanel();
            autoSave();
            return;
        }

        if (!clipboard) return;

        saveHistory();

        createPolygonCut(
            clipboard.points.map(p => ({ x: p.x + 20, y: p.y + 20 })),
            true,
            clipboard.memo,
            clipboard.bubbles.map(b => ({ ...b, x: b.x + 20, y: b.y + 20 })),
            clipboard.narrations.map(n => ({ ...n, x: n.x + 20, y: n.y + 20 })),
            null,
            null,
            (clipboard.memos || []).map(m => ({ ...m, x: m.x + 20, y: m.y + 20 })),
            !!clipboard.openCut
        );

        autoSave();
        return;
    }

    if (e.key === "Delete") {
        e.preventDefault();

        if (selectedCharacterTag) {
            deleteCharacterTag(selectedCharacterTag);
            return;
        }

        if (selectedCut && selectedMemo) {
            saveHistory();
            selectedCut.memos = getCutMemos(selectedCut).filter(m => m !== selectedMemo);
            selectedMemo = null;
            selectCut(selectedCut);
            autoSave();
            return;
        }

        if (selectedCut && selectedBubble) {
            saveHistory();
            selectedCut.bubbles = selectedCut.bubbles.filter(b => b !== selectedBubble);
            selectedBubble = null;
            selectCut(selectedCut);
            autoSave();
            return;
        }

        if (selectedCut && selectedNarration) {
            saveHistory();
            selectedCut.narrations = selectedCut.narrations.filter(n => n !== selectedNarration);
            selectedNarration = null;
            selectCut(selectedCut);
            autoSave();
            return;
        }

        if (selectedCut) {
            saveHistory();
            selectedCut.svg.remove(); // <g> 그룹 제거
            // 해당 컷의 말풍선/나레이션/메모도 contentGroup에서 제거
            ['bubbleElements','narrationElements','memoTextElements'].forEach(key => {
                (selectedCut[key] || []).forEach(el => {
                    Object.values(el).forEach(node => {
                        if (node && node.remove && node !== el.data) node.remove();
                    });
                });
            });
            cuts = cuts.filter(cut => cut !== selectedCut);
            pages[currentPageIndex].cuts = cuts;
            selectedCut = null;
            selectedBubble = null;
            selectedNarration = null;
            selectedMemo = null;
            rebuildOverlay();
            updateCutNumbers();
            updateSidePanel();
            updatePageInfo();
            autoSave();
        }
    }
}, true);

/* =========================
   시작
========================= */

setupEraserCursor();

(async () => {
    const restored = await loadAutoSave();

    if (!restored) {
        if (projectTitleInput) {
            projectTitleInput.value = projectTitle;
        }
        loadCurrentPage();
        renderCharacterList();
        markSaved();
    }

    applyZoom();

    // 앱 시작 후 첫 번째 자동저장 즉시 실행 (타이머 기준점 설정)
    await autoSave(true);
})();

document.addEventListener("click", (e) => {
    const id = e.target.id;

    if (id === "contextAddCutBtn") {
        e.preventDefault();
        e.stopPropagation();

        addCutFromPageContext();
        hidePageContextMenu();
        return;
    }

    if (id === "contextDuplicatePageBtn") {
        e.preventDefault();
        e.stopPropagation();

        if (contextPageIndex !== null) {
            duplicatePage(contextPageIndex);
        }

        hidePageContextMenu();
        return;
    }

    if (id === "contextDeletePageBtn") {
        e.preventDefault();
        e.stopPropagation();

        if (contextPageIndex !== null) {
            saveCurrentPage();
            currentPageIndex = contextPageIndex;
            deletePage();
        }

        hidePageContextMenu();
        return;
    }

    if (id === "contextAddBubbleBtn") {
        e.preventDefault();
        e.stopPropagation();

        if (selectedCut) {
            addBubbleToCut(selectedCut);
        }

        hideCutContextMenu();
        return;
    }

    if (id === "contextAddNarrationBtn") {
        e.preventDefault();
        e.stopPropagation();

        if (selectedCut) {
            addNarrationToCut(selectedCut);
        }

        hideCutContextMenu();
        return;
    }

    if (id === "contextAddMemoBtn") {
        e.preventDefault();
        e.stopPropagation();

        if (selectedCut) {
            addMemoToCut(selectedCut);
        }

        hideCutContextMenu();
        return;
    }

    if (id === "contextBringToFrontBtn") {
        e.preventDefault();
        e.stopPropagation();

        bringSelectedToFront();
        hideCutContextMenu();
        return;
    }

    if (id === "contextToggleOpenCutBtn") {
        e.preventDefault();
        e.stopPropagation();

        if (selectedCut) {
            toggleOpenCut(selectedCut);
        }

        hideCutContextMenu();
        return;
    }
}, true);

document.addEventListener("contextmenu", (e) => {
    if (!selectedCut) return;

    const pageCanvas = document.getElementById("pageCanvas");

    if (!pageCanvas.contains(e.target)) return;
    if (!(e.target.closest && e.target.closest(".polygonCut"))) return;

    e.preventDefault();
    e.stopPropagation();

    hidePageContextMenu();
    showCutContextMenu(e);
}, true);

on("memoTabBtn", "click", () => {
    const dock = document.getElementById("memoDock");
    const btn = document.getElementById("memoTabBtn");

    if (!dock || !btn) return;

    dock.classList.toggle("open");

    if (dock.classList.contains("open")) {
        btn.textContent = "<";
    } else {
        btn.textContent = "메모";
    }
});

on("closeMemoPanelBtn", "click", () => {
    const dock = document.getElementById("memoDock");
    const btn = document.getElementById("memoTabBtn");

    if (!dock || !btn) return;

    dock.classList.remove("open");
    btn.textContent = "메모";
});

on("contextAddPageAfterBtn", "click", (e) => {
    e.preventDefault();
    e.stopPropagation();

    if (contextPageIndex === null) return;

    addPageAfter(contextPageIndex);

    hidePageContextMenu();
});

document.addEventListener("click", (e) => {
    if (e.target.id === "contextAddPageAfterBtn") {
        e.preventDefault();
        e.stopPropagation();

        if (contextPageIndex === null) return;

        addPageAfter(contextPageIndex);
        hidePageContextMenu();

        return;
    }
}, true);

on("clearPageBtn", "click", clearCurrentPage);
on("clearDrawingBtn", "click", clearCurrentDrawing);

function clearCurrentDrawing() {
    const ok = confirm(`${currentPageIndex + 1}P의 그림(드로잉)만 삭제할까요?\n이 작업은 실행 취소 전까지 복구할 수 없습니다.`);
    if (!ok) return;

    drawingLayers.forEach(layer => {
        layer.ctx.clearRect(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);
    });
    saveCurrentDrawing();
    autoSave();
}

function clearCurrentPage() {
    const ok = confirm(
        `${currentPageIndex + 1}P의 컷, 말풍선, 나레이션, 메모, 드로잉을 모두 삭제할까요?\n이 작업은 실행 취소 전까지 복구할 수 없습니다.`
    );

    if (!ok) return;

    saveHistory();

    pages[currentPageIndex] = createEmptyPage();

    cuts = pages[currentPageIndex].cuts;

    loadCurrentPage();
    autoSave();
}
