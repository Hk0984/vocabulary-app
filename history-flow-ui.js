(function(root) {
    'use strict';
    let questions=[], master, active, request=0;
    const el=id=>document.getElementById(id);
    const say=message=>{el('flowStatus').textContent=message;};
    function button(label,action,container=el('flowChoices')) {
        const b=document.createElement('button');b.textContent=label;b.type='button';b.addEventListener('click',action);container.appendChild(b);return b;
    }
    function settings() {
        return Object.fromEntries(['type','periods','centuries','areas','count'].map(key=>{
            const node=el('flow_'+key);
            return [key,['periods','centuries','areas'].includes(key)?Array.from(node.selectedOptions,o=>o.value).filter(Boolean):node.value];
        }));
    }
    function candidates(){return root.HistoryFlow.filter(questions,settings(),master);}
    function update(){const n=candidates().length; say(questions.length?`条件に合う問題：${n}問`:'まだ問題が登録されていません');el('flowStart').disabled=!n;}
    root.openHistoryFlow=async function() {
        const token=++request;active=null;questions=[];
        showPage('flowPage');const page=pageGeneration;
        el('flowSettings').hidden=false;el('flowQuiz').hidden=true;el('flowActions').hidden=true;
        say('問題データを読み込んでいます…');el('flowStart').disabled=true;
        el('flowErrors').textContent='';
        try {
            const regionResponse=await fetch('history-regions.json');
            if(!regionResponse.ok)throw Error();
            const regions=await regionResponse.json();
            if(token!==request||page!==pageGeneration)return;
            master=root.HistoryClassification.validateMaster(regions);
            const loaded=await root.HistoryFlowSource.load(master);
            if(token!==request||page!==pageGeneration)return;
            questions=loaded.questions;
            el('flowErrors').textContent=loaded.errors.map(e=>`行${e.index} (${e.id ?? 'IDなし'}): ${e.reason}`).join('\n');
            for(const axis of ['periods','centuries','areas']) {
                const select=el('flow_'+axis);select.replaceChildren();
                const codes=[...new Set(questions.flatMap(q=>q[{periods:'period_codes',centuries:'century_codes',areas:'area_codes'}[axis]].split(';').filter(Boolean)))];
                // Include region ancestors so a broad region filter includes descendants.
                if(axis==='areas')for(const node of master.values())if(node.active&&!codes.includes(node.code))codes.push(node.code);
                for(const code of codes) {const option=document.createElement('option');option.value=code;option.textContent=root.HistoryClassification.PERIOD_LABELS[code]||master.get(code)?.label||code;select.appendChild(option);}
            }
            update();
        } catch (error) {if(token===request&&page===pageGeneration)say(error instanceof root.HistoryFlowSource.SourceError?error.message:'問題データを読み込めません。形式・接続を確認して選び直してください。');}
    };
    function start() {
        const pool=candidates();if(!pool.length)return;
        const count=settings().count;
        const ordered=el('flow_order').value==='registered'?pool:root.HistoryFlow.shuffle(pool);
        active=root.HistoryFlow.session(ordered.slice(0,count==='all'?pool.length:Number(count)));
        root.StudyProgress?.start('legacy');
        el('flowSettings').hidden=true;el('flowQuiz').hidden=false;el('flowActions').hidden=true;render();
    }
    function render() {
        const session=active, page=pageGeneration, q=session.current;
        const live=()=>active===session&&pageGeneration===page&&session.current===q;
        const container=el('flowChoices');container.replaceChildren();el('flowNext').hidden=true;el('flowExplanation').textContent='';
        if(!q){
            root.StudyProgress?.finish();
            const s=session.summary;el('flowQuiz').hidden=true;el('flowActions').hidden=false;
            say(`出題数 ${s.total}問／正解 ${s.correct}問／不正解 ${s.incorrect}問／正答率 ${s.accuracy}%`);return;
        }
        say(`${session.summary.total+1}問目`);el('flowQuestion').textContent=q.type === 'cloze'
            ? q.question.replace(/\{[^{}]+\}/g, token => '（' + (q.blanks.findIndex(blank => token === '{'+blank.id+'}') + 1) + '）')
            : q.question;
        const options=session.options(), selected=[];
        const blanks = q.type === 'cloze' ? q.blanks.length : 0;
        root.StudyProgress?.present({ subject: '世界史', material: '世界史の流れ（旧形式）', genre: '世界史の流れ',
            kind: blanks ? 'long' : 'quiz', format: blanks ? '複数空欄補充' : q.type === 'ordering' ? '並べ替え' : '同時代判定' },
            { blanks, original: blanks ? q.id : '' });
        const result=(answer, selectedButton)=>{
            if(!live())return;
            const correct=session.submit(answer);if(correct===null)return;
            root.StudyProgress?.grade(correct, blanks, blanks ? session.lastGrade.points : 0);
            container.querySelectorAll('button').forEach(b=>{b.disabled=true;});
            selectedButton?.classList.add('quiz-selected');
            if (q.type === 'cloze') {
                const answers = q.blanks.map(blank => blank.mode === 'choice'
                    ? blank.choices.find(entry => entry.correct).text : blank.accepted[0]);
                const completed = q.question.replace(/\{([^{}]+)\}/g, (_,id) => answers[q.blanks.findIndex(blank => blank.id === id)]);
                const grade = session.lastGrade;
                const details = grade.results.map((ok,i) => `${i+1}番 ${ok?'正解':'不正解'}`).join('／');
                el('flowExplanation').textContent = `空欄 ${grade.points}/${grade.total} 正解（${details}）\n${completed}\n${q.explanation}`;
                el('flowNext').hidden = false;
                return;
            }
            const items=q.choices||q.events, answerIds=Array.isArray(q.answer)?q.answer:[q.answer];
            el('flowExplanation').textContent=(correct?'正解です。':'不正解です。')+' 正解：'+answerIds.map(id=>items.find(v=>v.id===id).text).join(' → ')+'\n'+q.explanation;
            el('flowNext').hidden=false;
        };
        if(q.type==='contemporary')for(const item of options) {
            const choice=button(item.text,()=>result(item.id,choice));
            choice.className='flow-choice';
        }
        else if (q.type === 'cloze') {
            const controls = q.blanks.map((blank,i) => {
                const label = document.createElement('label');
                label.textContent = `空欄 ${i+1}`;
                label.className = 'flow-blank';
                const control = document.createElement(blank.mode === 'choice' ? 'select' : 'input');
                if (blank.mode === 'choice') {
                    const placeholder = document.createElement('option');
                    placeholder.textContent = '選択してください';
                    placeholder.value = '';
                    control.appendChild(placeholder);
                    for (const item of root.HistoryFlow.shuffle(blank.choices)) {
                        const option = document.createElement('option');
                        option.value = item.id;
                        option.textContent = item.text;
                        control.appendChild(option);
                    }
                } else {
                    control.type = 'text';
                    control.maxLength = 500;
                    control.autocomplete = 'off';
                }
                label.appendChild(control);
                container.appendChild(label);
                return control;
            });
            const submit = button('回答確定', () => {
                result(controls.map(control => control.value));
                if (session.answered) controls.forEach(control => { control.disabled = true; });
            });
            const refresh = () => { submit.disabled = controls.some(control => !control.value.trim()); };
            controls.forEach(control => {
                control.addEventListener('input',refresh);
                control.addEventListener('change',refresh);
            });
            refresh();
        } else {
            const order=document.createElement('p');order.setAttribute('aria-live','polite');container.appendChild(order);
            const buttons=[];
            const refresh=()=>{order.textContent='選択順：'+selected.map((id,i)=>`${i+1}. ${q.events.find(v=>v.id===id).text}`).join(' → ');buttons.forEach(([b,id])=>{b.disabled=selected.includes(id);});submit.disabled=selected.length!==options.length;};
            for(const item of options)buttons.push([button(item.text,()=>{if(!live()||session.answered)return;selected.push(item.id);refresh();}),item.id]);
            button('ひとつ取り消す',()=>{if(!live()||session.answered)return;selected.pop();refresh();});
            button('やり直す',()=>{if(!live()||session.answered)return;selected.length=0;refresh();});
            const submit=button('回答確定',()=>result([...selected]));refresh();
        }
        el('flowNext').onclick=()=>{if(live()&&session.next())render();};
    }
    document.addEventListener('DOMContentLoaded',()=>{
        el('flowStart').addEventListener('click',start);
        el('flowRetry').addEventListener('click',start);
        el('flowChange').addEventListener('click',()=>{root.StudyProgress?.finish();active=null;el('flowActions').hidden=true;el('flowQuiz').hidden=true;el('flowSettings').hidden=false;update();});
        el('flowSettings').addEventListener('change',()=>{if(master)update();});
    });
})(window);
