/* History quiz: reads only the dedicated public spreadsheet. */
(function (root) {
    "use strict";

    const HEADERS = [
        "id", "source_id", "question", "choice1", "choice2", "choice3", "choice4",
        "answer", "explanation"
    ];

    function hasExpectedHeaders(values) {
        const current = [...HEADERS, 'period_codes', 'century_codes', 'area_codes', 'time_ranges'];
        return Array.isArray(values) && values.length > 0 && Array.isArray(values[0]) &&
            [HEADERS, current].some(headers => values[0].length === headers.length &&
            headers.every((header, index) => values[0][index] === header));
    }

    function parseHistoryQuestionValues(values) {
        if (!hasExpectedHeaders(values) || values.length < 2) return [];

        const questions = [];
        const headers = values[0];
        const seen = new Set();
        for (const sourceRow of values.slice(1)) {
            if (!Array.isArray(sourceRow)) continue;
            if (sourceRow.some(value => value != null && !["string", "number"].includes(typeof value))) continue;
            let row = Object.fromEntries(headers.map((header, index) => [header, String(sourceRow[index] ?? "")]));
            if (sourceRow.length > headers.length || HEADERS.some(header => header !== "explanation" && !row[header].trim())) continue;
            if (!/^[1-4]$/.test(row.answer)) continue;
            if (new Set([row.choice1, row.choice2, row.choice3, row.choice4].map(c=>c.trim())).size !== 4) continue;
            if (seen.has(row.id)) continue;
            if (headers.length === 9) row = {...row,period_codes:'unclassified',century_codes:'',area_codes:'unclassified',time_ranges:''};
            else {
                try { root.HistoryClassification.validate(row, root.HistoryClassification.master); }
                catch { continue; }
            }
            seen.add(row.id);
            questions.push(row);
        }
        return questions;
    }

    function isCorrect(question, selectedNumber) {
        return Boolean(question) && String(selectedNumber) === question.answer;
    }

    function parseDataset(values, config = {}) {
        if (!hasExpectedHeaders(values)) throw new Error('公開問題のヘッダが不正です。');
        if (config.requireCurrentSchema && values[0].length !== 13) throw new Error('新環境には13列の公開シートが必要です。');
        if (config.expectedIdPrefix) {
            if (!/^hv1_[a-z][a-z0-9_]{1,40}_$/.test(config.expectedIdPrefix)) throw new Error('新環境のID設定が不正です。');
            for (const row of values.slice(1)) {
                if (!Array.isArray(row) || !row.some(v=>v!==''&&v!=null)) continue;
                const id=String(row[0]??'');
                if (!id.startsWith(config.expectedIdPrefix) || !/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw new Error('別環境の問題IDが混在しています。');
            }
        }
        return parseHistoryQuestionValues(values);
    }

    function shuffled(items, random = Math.random) {
        const result = [...items];
        for (let i = result.length - 1; i > 0; i -= 1) {
            const j = Math.floor(random() * (i + 1));
            [result[i], result[j]] = [result[j], result[i]];
        }
        return result;
    }

    function createSession(items, count = 10, random = Math.random, order = 'random') {
        const unique = [...new Map(items.map(item => [item.id, item])).values()];
        const limit = count === "unlimited" ? unique.length : Math.max(1, Number(count) || 10);
        const ordered = order === 'registered' ? unique : shuffled(unique, random);
        return ordered.slice(0, limit).map(question => {
            const extra = root.HISTORY_QUIZ_DETAILS?.details;
            const candidate = extra && Object.hasOwn(extra, question.id) ? extra[question.id] : null;
            const optionTexts = [question.choice1, question.choice2, question.choice3, question.choice4];
            const details = candidate && candidate.question === question.question && candidate.answer === question.answer &&
                optionTexts.every((text, index) => text === candidate.choices[index]) ? candidate : null;
            const choices = shuffled(optionTexts.map((text, index) => ({
                text, correct: isCorrect(question, index + 1),
                ...(details && { explanation: details.explanations[index], location: details.locations[index] }),
            })), random);
            return { ...question, choices,
                ...(details?.kind && { mapKind: details.kind }),
                ...(details?.reviewedExplanation && { reviewedExplanation: details.reviewedExplanation }),
            };
        });
    }

    function mergeHistoryExplanations(rightExplanation, questionExplanation) {
        const right = String(rightExplanation ?? '').trim();
        const general = String(questionExplanation ?? '').trim();
        if (!right) return general;
        if (!general) return right;
        const canonical = value => value.normalize('NFKC')
            .replace(/[\s\u3000]+/g, '')
            .replace(/[。．.、，,！？!?「」『』（）()：:；;]/g, '');
        const generalKey = canonical(general);
        const rightKey = canonical(right);
        if (generalKey.includes(rightKey)) return general;
        if (rightKey.includes(generalKey)) return right;
        const additions = (right.match(/[^。！？]+[。！？]?/g) ?? [right])
            .map(sentence => sentence.trim())
            .filter(sentence => canonical(sentence) && !generalKey.includes(canonical(sentence)));
        return additions.length ? general + '\n\n補足：' + additions.join('') : general;
    }

    root.HistoryQuestionCore = { HEADERS, hasExpectedHeaders, parseHistoryQuestionValues, parseDataset, isCorrect, createSession, mergeHistoryExplanations };
    if (typeof module !== "undefined" && module.exports) module.exports = root.HistoryQuestionCore;

    if (typeof document === "undefined") return;

    let questions = [];
    let currentIndex = 0;
    let answered = false;
    let correctCount = 0;
    let requestId = 0;
    let detailsRequest;

    function element(id) { return document.getElementById(id); }

    function textElement(tag, text) {
        const node = document.createElement(tag);
        node.textContent = text;
        return node;
    }

    function svgElement(tag, attributes) {
        const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
        for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
        return node;
    }

    function longitudeNear(longitude, reference) {
        return longitude + 360 * Math.round((reference - longitude) / 360);
    }

    function mapProjection(locations) {
        const longitudes = locations.map(({ point }) => point[0]).sort((a, b) => a - b);
        let gap = -1;
        let reference = longitudes[0];
        longitudes.forEach((longitude, index) => {
            const next = longitudes[index + 1] ?? longitudes[0] + 360;
            if (next - longitude > gap) {
                gap = next - longitude;
                reference = next + (360 - gap) / 2;
            }
        });
        const bounds = locations.map(({ point: [lon, lat], box }) => {
            const shifted = longitudeNear(lon, reference);
            const offset = shifted - lon;
            return box ? [box[0] + offset, box[1], box[2] + offset, box[3]] : [shifted, lat, shifted, lat];
        });
        const west = Math.min(...bounds.map(box => box[0]));
        const south = Math.min(...bounds.map(box => box[1]));
        const east = Math.max(...bounds.map(box => box[2]));
        const north = Math.max(...bounds.map(box => box[3]));
        const centerLon = (west + east) / 2;
        const centerLat = (south + north) / 2;
        const factor = Math.max(0.35, Math.cos(centerLat * Math.PI / 180));
        const scale = Math.min(550 / Math.max((east - west) * factor, 5), 248 / Math.max(north - south, 3));
        return {
            centerLon,
            project: ([lon, lat], offset = 0) => [320 + (lon + offset - centerLon) * scale * factor, 150 - (lat - centerLat) * scale],
        };
    }

    function visibleMapPath(rings, projection) {
        const paths = [];
        for (const ring of rings) {
            const middleOffset = longitudeNear(ring[0][0], projection.centerLon) - ring[0][0];
            for (const offset of [middleOffset - 360, middleOffset, middleOffset + 360]) {
                const points = ring.map(point => projection.project(point, offset));
                if (points.every(([x]) => x < 0) || points.every(([x]) => x > 640) ||
                    points.every(([, y]) => y < 0) || points.every(([, y]) => y > 300)) continue;
                paths.push("M" + points.map(([x, y]) => x.toFixed(1) + "," + y.toFixed(1)).join("L") + "Z");
            }
        }
        return paths.join("");
    }

    function renderMap(question, selectedIndex = null) {
        const target = element("historyMap");
        if (!target) return;
        target.hidden = true;
        target.replaceChildren();
        if (!question.mapKind) return;
        const atlas = root.HISTORY_QUIZ_DETAILS.atlas;
        const byCode = new Map(atlas.filter(([code]) => /^[A-Z]{3}$/.test(code)).map(entry => [entry[0], entry]));
        const locations = question.choices.map(choice => {
            if (question.mapKind === "point") return { point: choice.location };
            const [, point, box] = byCode.get(choice.location);
            return { point, box };
        });
        const projection = mapProjection(locations);
        const caption = textElement("figcaption", selectedIndex === null ? "白地図（現在の地図）" : "位置の確認（現在の地図）");
        const svg = svgElement("svg", { viewBox: "0 0 640 300", "aria-hidden": "true" });
        const legend = document.createElement("ul");
        const revealed = new Map();
        if (selectedIndex !== null) {
            root.StudyUI?.choices(choices, question.choices.map(choice => choice.text));
        element("historyQuestion").classList?.toggle?.("is-long-prompt", question.question.length > 30);
        const scroll = element("historyQuestion").closest?.(".study-scroll");
        if (scroll) scroll.scrollTop = 0;
        question.choices.forEach((choice, index) => {
                if (choice.correct || index === selectedIndex) {
                    const result = choice.correct ? "correct" : "incorrect";
                    revealed.set(index, result);
                    const item = textElement("li", (index + 1) + ". " + choice.text + (choice.correct ? "（正解）" : "（選んだ答え）"));
                    item.className = "history-map-" + result;
                    legend.appendChild(item);
                }
            });
        }
        const highlighted = new Map();
        if (question.mapKind === "country") {
            for (const [index, result] of revealed) highlighted.set(question.choices[index].location, result);
        }
        const highlights = [];
        for (const [code, , , rings] of atlas) {
            const path = visibleMapPath(rings, projection);
            if (!path) continue;
            const result = highlighted.get(code);
            const shape = svgElement("path", { d: path, "fill-rule": "evenodd", class: result ? "history-map-" + result : "history-map-land" });
            if (result) highlights.push(shape);
            else svg.appendChild(shape);
        }
        highlights.forEach(shape => svg.appendChild(shape));
        const pins = [...revealed].map(([index, result]) => {
            const [lon, lat] = locations[index].point;
            const [x, y] = projection.project([longitudeNear(lon, projection.centerLon), lat]);
            return { index, result, x, y };
        });
        if (pins.length === 2 && Math.hypot(pins[0].x - pins[1].x, pins[0].y - pins[1].y) < 44) {
            // Keep the geographic anchors in place and move the two number labels apart.
            pins.sort((first, second) => first.x - second.x || first.y - second.y);
            const middle = (pins[0].x + pins[1].x) / 2;
            const top = Math.min(pins[0].y, pins[1].y);
            const labelY = top >= 42 ? top - 24 : Math.max(pins[0].y, pins[1].y) + 24;
            pins[0].label = [middle - 22, labelY];
            pins[1].label = [middle + 22, labelY];
        }
        for (const { index, result, x, y, label } of pins) {
            const pin = svgElement("g", { class: "history-map-" + result });
            const [labelX, labelY] = label ?? [x, y];
            if (label) {
                pin.appendChild(svgElement("line", { class: "history-map-leader", x1: x, y1: y, x2: labelX, y2: labelY }));
                pin.appendChild(svgElement("circle", { class: "history-map-anchor", cx: x, cy: y, r: 3 }));
            }
            pin.appendChild(svgElement("circle", { class: "history-map-pin-label", cx: labelX, cy: labelY, r: 15 }));
            const number = svgElement("text", { x: labelX, y: labelY, "text-anchor": "middle", "dominant-baseline": "central" });
            number.textContent = index + 1;
            pin.appendChild(number);
            svg.appendChild(pin);
        }
        const source = textElement("small", "地図データ Natural Earth / QGIS");
        target.appendChild(caption);
        target.appendChild(svg);
        if (revealed.size) target.appendChild(legend);
        target.appendChild(source);
        target.hidden = false;
    }

    function clearReview() {
        for (const id of ["historyWrongExplanation", "historyMap"]) {
            const target = element(id);
            if (target) {
                target.hidden = true;
                target.replaceChildren();
            }
        }
    }

    async function ensureHistoryRegions() {
        const core = root.HistoryClassification;
        if (!core) throw new Error('分類機能を読み込めません。画面を更新してください。');
        if (!core.master) {
            const response = await fetch('./history-regions.json', {cache:'no-store'});
            if (!response.ok) throw new Error('地域マスターを読み込めません。');
            core.setRegions(await response.json());
        }
        return core.master;
    }

    async function ensureHistoryQuizDetails() {
        if (!root.HISTORY_QUIZ_DETAILS_ASSET || root.HISTORY_QUIZ_DETAILS) return;
        detailsRequest ??= (async () => {
            try {
                const response = await fetch('./history-quiz-details.json', { signal: AbortSignal.timeout?.(5000) });
                if (!response.ok) return;
                const payload = await response.json();
                if (payload?.details && typeof payload.details === "object" && Array.isArray(payload.atlas)) {
                    root.HISTORY_QUIZ_DETAILS = payload;
                }
            } catch {
                // Preserve access to the base questions if the optional asset is unavailable.
            }
        })();
        await detailsRequest;
        detailsRequest = undefined;
    }

    async function loadHistoryQuestions() {
        await Promise.all([ensureHistoryRegions(), ensureHistoryQuizDetails()]);
        const config = root.HISTORY_QUESTIONS_CONFIG || {};
        if (!config.spreadsheetId || !config.sheetName || !config.apiKey) throw new Error('問題データの接続設定が必要です');
        const cacheKey = 'qa:' + JSON.stringify([config.spreadsheetId, config.sheetName, config.expectedIdPrefix, config.requireCurrentSchema]);
        const target = 'https://sheets.googleapis.com/v4/spreadsheets/' + encodeURIComponent(config.spreadsheetId) +
            '/values/' + encodeURIComponent("'" + config.sheetName + "'") + '?key=' + encodeURIComponent(config.apiKey);
        let response;
        try { response = await fetch(target, { cache: 'no-store' }); }
        catch (error) {
            const cached = await root.studyPublicCache?.(cacheKey)?.catch(() => undefined);
            if (cached && hasExpectedHeaders(cached)) return parseDataset(cached, config);
            throw error;
        }
        if (!response.ok) throw new Error('問題を取得できませんでした。');
        const data = await response.json();
        if (!data || (data.values !== undefined && !Array.isArray(data.values))) throw new Error('公開問題の形式が不正です。');
        if (!data.values?.length) {
            if (config.requireCurrentSchema) throw new Error('新環境の公開シートに13列ヘッダを設定してください。');
            return [];
        }
        if (!hasExpectedHeaders(data?.values)) throw new Error('公開問題の形式が不正です（9列または13列が必要）。');
        const questions = parseDataset(data.values, config);
        void root.studyPublicCache?.(cacheKey, data.values)?.catch(() => {});
        return questions;
    }

    function resetHistoryQuiz() {
        requestId += 1;
        checkpoint = null;
        questionOffset = 0;
        drillOptions = undefined;
        missed = [];
        questions = [];
        currentIndex = 0;
        answered = false;
        correctCount = 0;
        for (const id of ["historyStatus", "historyProgress", "historyAccuracy", "historyQuestion", "historyChoices", "historyResult", "historyExplanationText", "historySummary", "historySaveStatus"]) {
            const target = element(id);
            if (target) target.textContent = "";
        }
        element("historyExplanation").hidden = true;
        clearReview();
        for (const id of ["historyQuiz", "historyNext", "historyEndActions"]) {
            const target = element(id);
            if (target) target.style.display = "none";
        }
    }

    function setStatus(message, retry) {
        const status = element("historyStatus");
        status.replaceChildren();
        status.textContent = message;
        const endActions = element("historyEndActions");
        if (endActions) endActions.style.display = "none";
        if (retry) {
            const button = document.createElement("button");
            button.type = "button";
            button.className = "secondary-button history-action";
            button.textContent = "再読み込み";
            button.addEventListener("click", startHistoryQuiz);
            status.appendChild(document.createElement("br"));
            status.appendChild(button);
        }
    }

    let drillOptions, missed = [], checkpoint = null, questionOffset = 0;

    async function startHistoryQuiz(options = {}) {
        root.StudyProgress?.finish();
        const thisRequest = ++requestId;
        drillOptions = { ...options, resume: undefined };
        checkpoint = null;
        questionOffset = options.resume?.offset ?? 0;
        missed = options.resume?.prior.filter(row => !row.correct).map(row => row.question) ?? [];
        if (typeof root.showPage === "function") root.showPage("historyPage");
        element("historyQuiz").style.display = "none";
        element("historyEndActions").style.display = "none";
        questions = [];
        currentIndex = 0;
        answered = false;
        correctCount = options.resume?.prior.filter(row => row.correct).length ?? 0;
        element("historySummary").textContent = "";
        element("historySaveStatus").textContent = "";
        const count = options.count || element("historyCount")?.value || 10;
        const config = root.HISTORY_QUESTIONS_CONFIG || {};
        if (!config.spreadsheetId || !config.sheetName || !config.apiKey) {
            setStatus("問題データの接続設定が必要です", false);
            return;
        }

        setStatus("問題を読み込み中です…", false);
        try {
            if (options.questions) {
                questions = createSession(options.questions, count, Math.random, options.order);
                if (!questions.length) { setStatus('条件に合う問題がありません。学習設定を変更してください。', false); return; }
                const saved = root.startHistoryCheckpoint ? await root.startHistoryCheckpoint(questions, options.resume) : null;
                if (thisRequest !== requestId) return;
                checkpoint = saved;
                element('historyStatus').textContent = root.historySavingNotice?.() || '';
                element('historyQuiz').style.display = '';
                renderQuestion();
                if (options.resume?.removed) element('historySaveStatus').textContent =
                    `変更・削除された ${options.resume.removed} 問を除いて再開しました。`;
                return;
            }
            if (root.HistoryClassification) await ensureHistoryRegions();
            if (root.HISTORY_QUIZ_DETAILS_ASSET) await ensureHistoryQuizDetails();
            if (thisRequest !== requestId) return;
            const range = encodeURIComponent("'" + config.sheetName + "'");
            const url = "https://sheets.googleapis.com/v4/spreadsheets/" + encodeURIComponent(config.spreadsheetId) +
                "/values/" + range + "?key=" + encodeURIComponent(config.apiKey);
            const response = await fetch(url, { cache: "no-store" });
            if (!response.ok) throw new Error("sheet request failed");
            const data = await response.json();
            if (thisRequest !== requestId) return;
            if (!data || (data.values !== undefined && !Array.isArray(data.values))) {
                setStatus("問題データの形式が不正です。シートの列構成を確認してください。", false);
                return;
            }
            const values = data.values || [];
            if (values.length === 0) {
                if (config.requireCurrentSchema) throw new Error('新環境のヘッダがありません。');
                setStatus("公開用の問題データはまだありません。", false);
                return;
            }
            if (!hasExpectedHeaders(values)) {
                setStatus("問題データの形式が不正です。シートの列構成を確認してください。", false);
                return;
            }
            const sourceRowCount = values.length - 1;
            const validQuestions = parseDataset(values,config);
            questions = createSession(validQuestions, count, Math.random, options.order);
            if (sourceRowCount === 0) {
                setStatus("公開用の問題データはまだありません。", false);
                return;
            }
            if (!questions.length) {
                setStatus("有効な問題データがありません。シートの問題行を確認してください。", false);
                return;
            }
            element("historyStatus").replaceChildren();
            if (validQuestions.length < sourceRowCount) {
                element("historyStatus").textContent =
                    "不正な問題データ " + (sourceRowCount - validQuestions.length) + " 件を除外しました。";
            }
            element("historyQuiz").style.display = "";
            renderQuestion();
        } catch (_) {
            if (thisRequest !== requestId) return;
            setStatus("問題を取得できませんでした。接続設定と公開データを確認してください。", true);
        }
    }

    function renderQuestion() {
        const question = questions[currentIndex];
        if (currentIndex === 0) root.StudyProgress?.start('qa');
        root.StudyProgress?.present({ kind: 'quiz', subject: '世界史', material: '世界史一問一答', genre: '一問一答', format: '四択' });
        answered = false;
        document.body?.classList.add('study-active');
        const meter = element('historyProgressBar');
        if (meter) {
            meter.max = questions.length + questionOffset;
            meter.value = currentIndex + questionOffset + 1;
        }
        const context = element('historyContext');
        if (context) {
            const classification = root.HistoryClassification;
            context.textContent = [question.area_codes?.split(';').map(code => classification?.master?.get(code)?.label).filter(Boolean).join('・'),
                question.period_codes?.split(';').map(code => classification?.PERIOD_LABELS[code]).filter(Boolean).join('・')].filter(Boolean).join(' · ');
        }
        element("historyProgress").textContent = (currentIndex + questionOffset + 1) + " / " + (questions.length + questionOffset) + " 問";
        updateAccuracy(currentIndex + questionOffset);
        element("historyQuestion").textContent = question.question;
        element("historyResult").textContent = "";
        element("historyExplanation").hidden = true;
        element("historyExplanationText").textContent = "";
        clearReview();
        renderMap(question);
        element("historyNext").disabled = true;
        element("historyNext").style.display = "";
        const choices = element("historyChoices");
        choices.replaceChildren();
        root.StudyUI?.choices(choices, question.choices.map(choice => choice.text));
        element("historyQuestion").classList?.toggle?.("is-long-prompt", question.question.length > 30);
        const scroll = element("historyQuestion").closest?.(".study-scroll");
        if (scroll) scroll.scrollTop = 0;
        question.choices.forEach((choice, index) => {
            const sessionId = requestId;
            const questionIndex = currentIndex;
            const button = document.createElement("button");
            button.type = "button";
            button.className = "choice history-choice";
            button.textContent = choice.text;
            button.addEventListener("click", () => {
                if (sessionId === requestId && questionIndex === currentIndex) answerQuestion(index);
            });
            choices.appendChild(button);
        });
    }

    function answerQuestion(selectedIndex) {
        if (answered || !questions[currentIndex]) return;
        answered = true;
        const question = questions[currentIndex];
        const correct = question.choices[selectedIndex].correct;
        if (!checkpoint) root.StudyProgress?.grade(correct);
        if (correct) correctCount += 1;
        else missed.push(question);
        const choiceButtons = element("historyChoices").querySelectorAll("button");
        choiceButtons.forEach((button, index) => {
            button.disabled = true;
            if (index === selectedIndex) button.classList.add("quiz-selected");
            if (question.choices[index].correct) button.classList.add("correct");
            else if (index === selectedIndex) button.classList.add("incorrect");
        });
        element("historyResult").textContent = (correct ? "正解です。" : "不正解です。") +
            " 正解: " + question["choice" + question.answer];
        const rightExplanation = question.choices.find(choice => choice.correct).explanation;
        const explanation = question.reviewedExplanation ||
            mergeHistoryExplanations(rightExplanation, question.explanation);
        element("historyExplanationText").textContent = explanation;
        element("historyExplanation").hidden = !explanation;
        const wrong = question.choices[selectedIndex];
        if (!correct && wrong.explanation) {
            const feedback = element("historyWrongExplanation");
            feedback.appendChild(textElement("h3", "選んだ答え · " + wrong.text));
            feedback.appendChild(textElement("p", wrong.explanation));
            feedback.hidden = false;
        }
        if (question.mapKind) renderMap(question, selectedIndex);
        const next = element("historyNext");
        next.disabled = Boolean(checkpoint);
        next.textContent = currentIndex + 1 < questions.length ? "次の問題" : "結果を見る";
        next.style.display = "";
        element("historyResult").scrollIntoView?.({ block: "nearest" });
        const answeredCount = currentIndex + questionOffset + 1;
        updateAccuracy(answeredCount);
        if (typeof root.recordHistoryAnswer === "function") {
            const sessionId = requestId, index = currentIndex, savedCheckpoint = checkpoint;
            Promise.resolve().then(() => {
                if (sessionId !== requestId) return;
                return savedCheckpoint ? root.saveHistoryCheckpoint(savedCheckpoint, index, question, correct)
                    : root.recordHistoryAnswer(question, correct);
            }).then(saved => {
                if (sessionId !== requestId) return;
                if (saved && savedCheckpoint) root.StudyProgress?.grade(correct);
                if (!saved) element("historySaveStatus").textContent = savedCheckpoint ?
                    "この問題は別のタブで処理済みです。" : "履歴保存にはログインが必要です。";
            }).catch(() => {
                if (sessionId === requestId) element("historySaveStatus").textContent = "履歴を保存できませんでした。今回の成績は画面で確認できます。";
            }).finally(() => {
                if (sessionId === requestId && index === currentIndex) next.disabled = false;
            });
        }
    }

    function updateAccuracy(answeredCount) {
        element("historyAccuracy").textContent = "正答率 " +
            (answeredCount ? Math.round(correctCount / answeredCount * 100) : 0) + "%";
    }

    function nextHistoryQuestion() {
        if (!answered || element('historyNext').disabled) return;
        answered = false;
        currentIndex += 1;
        if (currentIndex >= questions.length) {
            root.StudyProgress?.finish();
            if (checkpoint) void root.clearVocabularyCheckpoint?.(checkpoint);
            checkpoint = null;
            element("historyQuiz").style.display = "none";
            document.body?.classList.remove('study-active');
            setStatus('', false);
            const summary = element('historySummary');
            const mistakes = missed.map(question => ({ prompt: question.question, answer: question['choice' + question.answer] }));
            const total = questions.length + questionOffset;
            if (root.StudyUI) root.StudyUI.result(summary, { correct: correctCount, total, mistakes });
            else summary.textContent = `学習終了：出題 ${total}問・正解 ${correctCount}問・不正解 ${total - correctCount}問（正答率 ${Math.round(100 * correctCount / total)}%）`;
            const wrong = element('historyWrongRetry');
            wrong.hidden = !mistakes.length;
            wrong.textContent = `間違えた${mistakes.length}問を復習する`;
            const sessionId = requestId;
            wrong.onclick = () => {
                if (sessionId === requestId) startHistoryQuiz({ questions: missed, count: missed.length, order: 'registered' });
            };
            element('historySameRetry').onclick = () => {
                if (sessionId === requestId) startHistoryQuiz(drillOptions);
            };
            element('historyEndActions').style.display = '';
            return;
        }
        renderQuestion();
    }

    root.startHistoryQuiz = startHistoryQuiz;
    root.nextHistoryQuestion = nextHistoryQuestion;
    root.resetHistoryQuiz = resetHistoryQuiz;
    root.loadHistoryQuestions = loadHistoryQuestions;
    root.ensureHistoryRegions = ensureHistoryRegions;
})(typeof window !== "undefined" ? window : globalThis);
