const $ = (id) => document.getElementById(id);

let waiting = null; // the question the owner needs to answer
let waitingId = null; // set when the question came from the agency, so the answer is recorded against it
let draft = null;
let saved = []; // titles of the answers saved in this session

async function call(action, body) {
  const audio = body instanceof Blob;
  const res = await fetch(`/api/${action}`, { method: 'POST', headers: { 'Content-Type': audio ? 'audio/wav' : 'application/json' }, body: audio ? body : JSON.stringify(body ?? {}) });
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error ?? 'Something went wrong');
  return res.json();
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}
function button(className, text, onClick) {
  const node = el('button', className, text);
  node.onclick = onClick;
  return node;
}

const show = (...nodes) => { delete $('screen').dataset.idle; $('screen').replaceChildren(...nodes); };

// ---- Check the bot ------------------------------------------------------------------------------

$('check').onsubmit = async (event) => {
  event.preventDefault();
  const question = $('visitor').value.trim();
  if (!question) return;
  $('reply').textContent = 'Checking...';
  try {
    const { answer, known } = await call('ask', { question });
    $('reply').textContent = known ? answer : `The bot doesn't know yet. ${answer}`;
  } catch (error) {
    $('reply').textContent = `That didn't work. ${error.message}`;
  }
};

// ---- The owner's phone --------------------------------------------------------------------------

// The idle screen checks for new questions every few seconds, and redraws only when they change.
let idleTimer = null;
let idleShown = '';
let confirmation = '';
async function showIdle({ poll = false } = {}) {
  clearTimeout(idleTimer);
  if (poll && !$('screen').dataset.idle) return;
  const { items } = await fetch('/api/open').then((r) => r.json()).catch(() => ({ items: [] }));
  if (waiting || (poll && !$('screen').dataset.idle)) return;
  idleTimer = setTimeout(() => showIdle({ poll: true }), 4000);
  const key = `${items.map((i) => i.id).join(',')}|${saved.length}|${confirmation}`;
  if (poll && key === idleShown) return;
  idleShown = key;
  renderIdle(items);
  $('screen').dataset.idle = '1';
}

function renderIdle(items) {
  const note = confirmation ? [el('p', 'saved', confirmation)] : [];
  if (items.length) {
    const list = el('div', 'queue');
    list.append(...items.map((item) => button('ask-this', item.question, () => { waiting = item.question; waitingId = item.id; showQuestion(); })));
    show(...note, el('h2', '', `Your agency has ${items.length} question${items.length === 1 ? '' : 's'} for you`), list);
  } else if (saved.length) {
    const list = el('ul', 'known');
    list.append(...saved.map((title) => el('li', '', title)));
    show(...note, el('h2', '', 'You answered'), list);
  } else {
    show(el('h2', '', "You're all caught up"), el('p', 'quiet', "When your agency finds a question your site can't answer, you'll see it here."));
  }
}

function showQuestion(problem) {
  const card = el('div', 'asked');
  card.append(el('span', 'quiet', 'Visitors asked'), el('q', '', waiting), el('span', '', "Your site doesn't say. Do you know?"));
  const spacer = el('div', 'push');
  spacer.append(button('big', 'Record an answer', record), button('link', 'Type it instead', showTyping), button('link', 'Back', () => { waiting = waitingId = null; showIdle(); }));
  show(card, ...(problem ? [el('p', 'quiet', problem)] : []), spacer);
}

function showTyping() {
  const box = el('textarea');
  box.setAttribute('aria-label', 'Your answer');
  show(el('h2', '', waiting), box, button('big push', 'Send', () => box.value.trim() && write(box.value.trim())));
  box.focus();
}

async function record() {
  const starting = $('screen').querySelector('.big');
  starting.disabled = true;
  starting.textContent = 'Starting the microphone';
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    if (!starting.isConnected) return stream.getTracks().forEach((track) => track.stop());
  } catch {
    if (!starting.isConnected) return;
    return showQuestion('The microphone is off. Allow it in your browser, or type your answer.');
  }
  const recorder = new MediaRecorder(stream);
  const chunks = [];
  recorder.ondataavailable = (event) => chunks.push(event.data);
  show(el('h2', '', waiting), el('p', 'status', 'Listening'), button('big recording push', 'Done', () => recorder.stop()));
  recorder.start();

  recorder.onstop = async () => {
    stream.getTracks().forEach((track) => track.stop());
    show(el('h2', '', 'Got it'), el('p', 'status', 'Listening back'));
    try {
      const { text } = await call('transcribe', await toWav(new Blob(chunks)));
      text?.trim() ? write(text.trim()) : showQuestion("I didn't catch that. Try again.");
    } catch {
      showQuestion("I couldn't hear that clearly. Try again, or type your answer.");
    }
  };
}

async function write(answer) {
  const status = el('p', 'status push', 'Writing it up');
  show(el('h2', '', 'You said'), el('p', 'said', answer), status);
  try {
    const page = await call('draft', { question: waiting, answer });
    if (page.unclear) return showQuestion(`I heard: "${answer}". That doesn't seem to answer the question. Try again.`);
    draft = { ...page, question: waiting };
    showReview();
  } catch {
    showQuestion("I couldn't write that up. Try again.");
  }
}

function showReview() {
  const page = el('div', 'page');
  page.append(el('h2', '', draft.title), el('p', '', draft.body));
  const actions = el('div', 'push');
  actions.append(button('big', 'Approve', approve), button('link', 'Try again', () => { draft = null; showQuestion(); }));
  show(page, actions);
}

async function approve() {
  show(el('h2', '', draft.title), el('p', 'status', 'Saving'));
  try {
    await call('teach', { question: draft.question, title: draft.title, body: draft.body, ...(waitingId ? { questionId: waitingId } : {}) });
    saved.push(draft.title);
    confirmation = 'Saved. The bot will use this answer.';
    waiting = waitingId = draft = null;
    showIdle();
  } catch {
    showReview();
  }
}

// Browsers record in different formats, so convert to one the API accepts.
async function toWav(blob) {
  const context = new AudioContext({ sampleRate: 16000 });
  const audio = await context.decodeAudioData(await blob.arrayBuffer());
  const samples = audio.getChannelData(0);
  const view = new DataView(new ArrayBuffer(44 + samples.length * 2));
  const text = (at, value) => [...value].forEach((c, i) => view.setUint8(at + i, c.charCodeAt(0)));
  text(0, 'RIFF'); view.setUint32(4, 36 + samples.length * 2, true); text(8, 'WAVEfmt ');
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, 16000, true); view.setUint32(28, 32000, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  text(36, 'data'); view.setUint32(40, samples.length * 2, true);
  samples.forEach((s, i) => view.setInt16(44 + i * 2, Math.max(-1, Math.min(1, s)) * 32767, true));
  context.close();
  return new Blob([view], { type: 'audio/wav' });
}

showIdle();
