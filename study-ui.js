(function (root) {
    'use strict';

    function element(tag, text, className) {
        const item = document.createElement(tag);
        if (text !== undefined) item.textContent = text;
        if (className) item.className = className;
        return item;
    }

    function choices(container, labels) {
        container.classList.toggle('is-long', labels.some(label => label.length > 26 || label.includes('\n')));
    }

    function result(container, { correct, total, mistakes, breakdown = [], unit = '問' }) {
        if (!container) return;
        const accuracy = total ? Math.round(correct / total * 100) : 0;
        const headline = element('div', undefined, 'study-result-headline');
        headline.append(element('p', '正答率'), element('strong', total ? accuracy + '%' : '—'),
            element('p', `${correct} / ${total} ${unit}正解`));
        const meter = element('progress', undefined, 'study-result-meter');
        meter.max = Math.max(total, 1);
        meter.value = correct;
        meter.setAttribute('aria-label', `${accuracy}% 正解`);
        const stats = element('dl', undefined, 'study-result-counts');
        for (const [label, value] of [['出題数', total], ['正解', correct], ['誤答', total - correct]]) {
            const item = element('div');
            item.append(element('dt', label), element('dd', String(value)));
            stats.append(item);
        }
        container.replaceChildren(headline, meter, stats);
        if (breakdown.length) {
            const list = element('ul', undefined, 'study-result-breakdown');
            list.append(...breakdown.map(text => element('li', text)));
            container.append(list);
        }
        if (!mistakes.length) return;
        container.append(element('h3', '間違えた問題'));
        for (const { prompt, answer } of mistakes) {
            const row = element('details', undefined, 'study-result-mistake');
            row.append(element('summary', prompt), element('p', answer));
            container.append(row);
        }
    }

    function bindSegments(container) {
        const select = document.getElementById(container.dataset.studySelect);
        const options = [...select.options].map(option => {
            const button = element('button', option.textContent);
            button.type = 'button';
            button.value = option.value;
            button.addEventListener('click', () => {
                select.value = button.value;
                select.dispatchEvent(new Event('change', { bubbles: true }));
            });
            return button;
        });
        const sync = () => options.forEach(button => button.setAttribute('aria-pressed', String(button.value === select.value)));
        container.replaceChildren(...options);
        select.addEventListener('change', sync);
        sync();
    }

    function visualViewport() {
        const viewport = root.visualViewport;
        if (!viewport) return;
        const update = () => document.documentElement.style.setProperty('--study-viewport', viewport.height + 'px');
        viewport.addEventListener('resize', update);
        update();
    }

    document.addEventListener('DOMContentLoaded', () => {
        document.querySelectorAll('[data-study-select]').forEach(bindSegments);
        visualViewport();
    });
    root.StudyUI = Object.freeze({ choices, result });
})(window);
