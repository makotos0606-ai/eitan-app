// ===== 設定 =====
const CONFIG = {
  grades: ['1年', '2年', '3年'],
  classes: ['1組', '2組', '3組', '4組', '5組', '6組'],
  numbers: Array.from({length: 50}, (_, i) => i + 1),
  lessons: Array.from({length: 12}, (_, i) => `Lesson ${i + 1}`),
   ranks: [
    { name: 'ペンギンちゃん',   emoji: '🐧', min: 0,     max: 599   },
    { name: 'イルカちゃん',     emoji: '🐬', min: 600,   max: 1999  },
    { name: 'パンダちゃん',     emoji: '🐼', min: 2000,  max: 4999  },
    { name: 'トラちゃん',       emoji: '🐯', min: 5000,  max: 11999 },
    { name: 'ユニコーンちゃん', emoji: '🦄', min: 12000, max: Infinity },
  ],
  points: {
    typingCorrect: 2,
    typingLesson: 10,   // 1レッスン完走ボーナス
    quizCorrect: 5,
    quizPerfect: 20,    // パーフェクトボーナス
    memoryMatch: 3,     // 神経衰弱：1ペア成功
    memoryComplete: 15, // 神経衰弱：全ペア完成ボーナス
    shooterHit: 3,      // シューター：正解1発
    shooterBonus: 10,   // シューター：ノーミスボーナス
    patternCorrect: 6,  // 文型パズル：1問正解
    patternPerfect: 25, // 文型パズル：全問正解ボーナス
  }
};

// ===== 状態管理 =====
const state = {
  screen: 'login',
  role: null,           // student | teacher
  student: null,        // 学年・組・番号のみタブ内で復元。ポイントはメモリーのみ
  typingState: null,
  quizState: null,
  teacherTab: 'words',
};

const db = window.__db;
const F  = window.__firebase;
const A  = window.__auth;

// ===== ユーティリティ =====
const app = document.getElementById('app');

function render(html) { app.innerHTML = html; }

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, ch => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[ch]);
}

function toast(msg, duration = 2500) {
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = msg;
  document.body.appendChild(el);
  setTimeout(() => el.remove(), duration);
}

// ===== アクティビティ開始前の共通カウントダウン =====
// token と state.screen の両方を確認し、別画面へ移動した後に古いタイマーが
// ゲームを開始してしまうのを防ぐ。
let _countdownToken = 0;

function startCountdown(activityLabel, onStart) {
  const token = ++_countdownToken;
  state.screen = 'countdown';
  render(`
    <div class="countdown-screen" role="status" aria-live="assertive">
      <div class="countdown-card">
        <div class="countdown-label">${activityLabel}</div>
        <div id="countdown-value" class="countdown-value">3</div>
        <div id="countdown-message" class="countdown-message">準備してね！</div>
      </div>
    </div>
  `);

  const steps = ['3', '2', '1', 'START!'];
  let index = 0;

  const showStep = () => {
    if (token !== _countdownToken || state.screen !== 'countdown') return;
    const valueEl = document.getElementById('countdown-value');
    const messageEl = document.getElementById('countdown-message');
    if (!valueEl) return;

    valueEl.textContent = steps[index];
    valueEl.classList.remove('countdown-pop', 'countdown-go');
    void valueEl.offsetWidth; // 同じ要素でアニメーションを再スタート
    valueEl.classList.add('countdown-pop');

    if (index === steps.length - 1) {
      valueEl.classList.add('countdown-go');
      if (messageEl) messageEl.textContent = 'スタート！';
      playSfx('start');
      setTimeout(() => {
        if (token !== _countdownToken || state.screen !== 'countdown') return;
        onStart();
      }, 600);
      return;
    }

    playSfx('countdown');
    index++;
    setTimeout(showStep, 720);
  };

  showStep();
}

function getRank(points) {
  for (let i = CONFIG.ranks.length - 1; i >= 0; i--) {
    if (points >= CONFIG.ranks[i].min) return CONFIG.ranks[i];
  }
  return CONFIG.ranks[0];
}

function getNextRank(points) {
  for (let i = 0; i < CONFIG.ranks.length - 1; i++) {
    if (points >= CONFIG.ranks[i].min && points <= CONFIG.ranks[i].max) {
      return CONFIG.ranks[i + 1];
    }
  }
  return null;
}

function rankProgress(points) {
  const rank = getRank(points);
  if (rank.max === Infinity) return 100;
  const total = rank.max - rank.min + 1;
  const done  = points - rank.min;
  return Math.min(100, Math.round((done / total) * 100));
}

// ===== DB ヘルパー =====

function profileLabel(profile) {
  return profile.grade + profile.class + profile.number + '番';
}

const personalBests = new Map();

function addPoints(studentId, pts) {
  const student = state.student;
  if (!student || student.id !== studentId) return;
  const oldRank = getRank(student.points);
  student.points += pts;
  const newRank = getRank(student.points);
  if (newRank.name !== oldRank.name) showRankUp(newRank);
  return student.points;
}

function savePersonalBest(kind, record) {
  const old = personalBests.get(kind);
  const metric = r => kind === 'typing' ? r.timeSec / r.total : r.timeSec;
  if (old && metric(old) <= metric(record)) return old;
  personalBests.set(kind, record);
  return record;
}

function personalBestLine(record, label, average = false) {
  const seconds = average ? record.timeSec / record.total : record.timeSec;
  return '<p style="font-weight:700">🏅 ' + label + ' ' + formatMemTime(seconds * 1000) + '</p>';
}
// 単語キャッシュ（5分間有効）— 2回目以降のロードを一瞬に
const _wordsCache = new Map();
const WORDS_CACHE_MS = 5 * 60 * 1000;

async function getWordsRaw(grade, cls, lesson) {
  const key = `${grade}|${cls}|${lesson}`;
  const hit = _wordsCache.get(key);
  if (hit && Date.now() - hit.at < WORDS_CACHE_MS) return hit.data;

  const q = F.query(
    F.collection(db, 'words'),
    F.where('grade', '==', grade),
    F.where('class', '==', cls),
    F.where('lesson', '==', lesson)
  );
  const snap = await F.getDocs(q);
  const data = snap.docs.map(material).filter(Boolean);
  _wordsCache.set(key, { at: Date.now(), data });
  return data;
}

// 語彙アクティビティ用（文型パズルのデータは除外）
async function getWords(grade, cls, lesson) {
  return (await getWordsRaw(grade, cls, lesson)).filter(w => w.kind !== 'pattern');
}

// 1年の指定レッスンでは、通常練習に本文の重要フレーズだけを使う。
// 教材の原本と、先生画面の管理・コピーには影響させない。
const GRADE_ONE_PRACTICE_PHRASES = new Map([
  ['Lesson 4', new Set([
    'simple signs', 'become popular', 'at the tokyo olympics', 'at every olympics',
    "show each country's culture", 'designing good pictograms', 'clear meanings',
    'for everyone', 'must be universal', 'for example', 'hot spring sign',
    'have a problem', 'look like', 'a bowl of soup', 'by adding three people',
    'soaking in a hot spring',
  ])],
  ['Lesson 8', new Set([
    'read letters', 'before that', 'american newspaper', 'some of', 'working for',
    'one thousand', 'ten thousand', 'continue to', 'make children happy', 'think of',
  ])],
]);

async function getPracticeWords(grade, cls, lesson) {
  const words = await getWords(grade, cls, lesson);
  const phrases = grade === '1年' ? GRADE_ONE_PRACTICE_PHRASES.get(lesson) : undefined;
  if (!phrases) return words;
  return words.filter(w => phrases.has(w.en.trim().toLowerCase()));
}

// 指定レッスンの文型パズル文を取得
async function getPatternsByLesson(grade, cls, lesson) {
  return (await getWordsRaw(grade, cls, lesson)).filter(w => w.kind === 'pattern');
}

// 学年・クラスの全文型パズル文を取得（生徒用）

async function getPatternsFor(grade, cls) {
  const q = F.query(
    F.collection(db, 'words'),
    F.where('grade', '==', grade),
    F.where('class', '==', cls)
  );
  const snap = await F.getDocs(q);
  return snap.docs.map(d => material(d)).filter(w => w?.kind === 'pattern');
}


function material(snapshot) {
  const d = snapshot.data();
  if (!CONFIG.grades.includes(d.grade) || !CONFIG.classes.includes(d.class) ||
      !CONFIG.lessons.includes(d.lesson) || typeof d.ja !== 'string' || d.ja.length > 600) return null;
  if (d.kind === 'pattern') {
    if (!Array.isArray(d.chunks) || d.chunks.length < 2 || d.chunks.length > 40 ||
        !d.chunks.every(c => c && Object.hasOwn(PAT_LABEL, c.role) && typeof c.text === 'string' && c.text.length <= 300)) return null;
    return { ...d, id: snapshot.id, pattern: d.chunks.map(c => c.role).join(' + ') };
  }
  if (typeof d.en !== 'string' || !d.en || d.en.length > 300) return null;
  return { ...d, id: snapshot.id, kind: 'word' };
}

async function getAllWords() {
  const snap = await F.getDocs(F.collection(db, 'words'));
  return snap.docs.map(material).filter(Boolean);
}

async function deleteWord(id) {
  await F.deleteDoc(F.doc(db, 'words', id));
  _wordsCache.clear();
}
// ===== 画面描画 =====

// --- ログイン ---
let loginPending = false;

function appCheckStatus(error) {
  const code = error?.code;
  const http = error?.customData?.httpStatus;
  if (Number.isInteger(http) && http >= 400 && http <= 599) return `AC-${http}`;
  if (code === 'appCheck/recaptcha-error') return 'AC-RECAPTCHA';
  if (code === 'appCheck/fetch-network-error') return 'AC-NETWORK';
  if (code === 'appCheck/throttled' || code === 'appCheck/initial-throttle') return 'AC-RETRY';
  return 'AC-ERROR';
}

function appConnectionMessage(error) {
  return `端末の安全性確認ができませんでした。通信状況を確認し、ブラウザで開き直してください（${appCheckStatus(error)}）。`;
}

function options(values) {
  return values.map(value => `<option value="${value}">${value}</option>`).join('');
}

function showLogin(tab = 'student', message = '') {
  state.screen = 'login';
  render(`
    <div class="page-center"><div class="card login-card">
      <div class="mascot">📚</div><h2>英単語チャレンジ！</h2>
      <div class="login-tabs">
        <button type="button" class="${tab === 'student' ? 'active' : 'inactive'}" data-click="showLogin" data-arg="student">生徒</button>
        <button type="button" class="${tab === 'teacher' ? 'active' : 'inactive'}" data-click="showLogin" data-arg="teacher">先生</button>
      </div>
      <form id="app-login">
        ${tab === 'student' ? `
          <div class="form-group"><label for="login-grade">学年</label>
            <select id="login-grade" required><option value="">学年を選ぶ</option>${options(CONFIG.grades)}</select></div>
          <div class="form-group"><label for="login-class">組</label>
            <select id="login-class" required><option value="">組を選ぶ</option>${options(CONFIG.classes)}</select></div>
          <div class="form-group"><label for="login-number">出席番号</label>
            <select id="login-number" required><option value="">番号を選ぶ</option>${options(CONFIG.numbers)}</select></div>
        ` : `
          <p>先生用パスワードを入力してください。</p>
          <div class="form-group"><label for="pw-input">パスワード</label>
            <input type="password" id="pw-input" autocomplete="off" maxlength="4096" required></div>
        `}
        <button type="submit" class="btn-primary btn-full">ログイン</button>
      </form>
      <button id="login-connection-check" type="button">接続を確認</button>
      <p id="login-error" role="status" style="color:#b91c1c;min-height:20px">${escapeHtml(message)}</p>
      <figure style="margin:0">
        <img src="./login-qr.png" width="180" height="180" style="max-width:100%;height:auto" alt="英単語チャレンジ！を開くQRコード">
        <figcaption style="font-size:.9rem;color:var(--muted)">別の端末で開く</figcaption>
      </figure>
    </div></div>
  `);
  document.getElementById('login-connection-check').addEventListener('click', async event => {
    if (loginPending) return;
    const button = event.currentTarget;
    const status = document.getElementById('login-error');
    button.disabled = true;
    status.textContent = '安全性確認中…';
    try {
      await A.verifyAppConnection();
      if (!loginPending) status.textContent = '安全性確認に成功しました。ログインをお試しください。';
    } catch (error) {
      if (!loginPending) status.textContent = appConnectionMessage(error);
    } finally {
      button.disabled = false;
    }
  });
  document.getElementById('app-login').addEventListener('submit', event => {
    event.preventDefault();
    if (loginPending) return;
    if (tab === 'teacher') {
      const pass = document.getElementById('pw-input');
      const password = pass.value;
      pass.value = '';
      completeLogin('teacher', password);
      return;
    }
    const grade = document.getElementById('login-grade').value;
    const cls = document.getElementById('login-class').value;
    const number = Number(document.getElementById('login-number').value);
    if (CONFIG.grades.includes(grade) && CONFIG.classes.includes(cls) && CONFIG.numbers.includes(number)) {
      completeLogin('student', null, { grade, class: cls, number });
    }
  });
}
const tabKey = 'eitan-login-v1';
function rememberLogin(details) {
  try {
    if (details) sessionStorage.setItem(tabKey, JSON.stringify(details));
    else sessionStorage.removeItem(tabKey);
  } catch { /* 保存が制限された端末では再読み込み時に再認証 */ }
}

async function restoreLogin() {
  try {
    await A.auth.authStateReady();
    const user = A.auth.currentUser;
    if (user) {
      const saved = JSON.parse(sessionStorage.getItem(tabKey));
      if (saved?.role === 'teacher' && !user.isAnonymous) return completeLogin('teacher', null, null, user);
      if (saved?.role === 'student' && CONFIG.grades.includes(saved.grade) &&
          CONFIG.classes.includes(saved.class) && CONFIG.numbers.includes(saved.number)) {
        const { grade, class: cls, number } = saved;
        if (!user.isAnonymous) await A.signOut(A.auth);
        return completeLogin('student', null, { grade, class: cls, number }, user.isAnonymous ? user : null);
      }
    }
  } catch { /* 破損した情報は復元しない */ }
  rememberLogin(null);
  if (A.auth.currentUser) await A.signOut(A.auth).catch(() => {});
  showLogin();
}

async function completeLogin(role, password, selection, restoredUser = null) {
  if (loginPending || state.role) return;
  loginPending = true;
  const loginError = document.getElementById('login-error');
  if (loginError) loginError.textContent = '確認中…';
  let stage = 'auth';
  try {
    stage = 'app-check';
    if (loginError) loginError.textContent = '安全性確認中…';
    await A.verifyAppConnection();
    stage = 'auth';
    const user = restoredUser || (role === 'student'
      ? await A.signInAnonymously(A.auth)
      : await A.signInWithEmailAndPassword(A.auth, 'teacher@staff.eitan.invalid', password)).user;
    stage = 'membership';
    if (role === 'student') {
      if (!user.isAnonymous || !selection) throw new Error('Access denied');
      state.student = { id: user.uid, ...selection, points: 0 };
    } else {
      if (role !== 'teacher' || user.isAnonymous) throw new Error('Access denied');
      const member = await F.getDocFromServer(F.doc(db, 'members', user.uid));
      const profile = member.data();
      if (!profile?.enabled || profile.role !== 'teacher') throw new Error('Access denied');
    }
    rememberLogin({ role, ...selection });
    state.role = role;
    stage = 'home';
    if (role === 'teacher') await showTeacher();
    else showHome();
  } catch (error) {
    state.role = null;
    state.student = null;
    rememberLogin(null);
    await A.signOut(A.auth).catch(() => {});
    const messages = {
      'auth/invalid-credential': 'パスワードが一致しません。入力をご確認ください。',
      'auth/wrong-password': 'パスワードが一致しません。入力をご確認ください。',
      'auth/too-many-requests': '試行回数が上限に達しました。時間をおいてお試しください。',
      'auth/network-request-failed': '通信状況を確認して、もう一度お試しください。',
      'auth/user-disabled': 'このログインは停止されています。担当の先生にご相談ください。',
    };
    const message = stage === 'auth'
      ? messages[error?.code] || 'ログイン認証を完了できませんでした。担当の先生にご相談ください（AUTH）。'
      : stage === 'app-check' ? appConnectionMessage(error)
      : error?.code === 'unavailable' ? '教材サーバーに接続できません。通信状況を確認してください（DB-NETWORK）。'
      : stage === 'membership' ? '利用権限を確認できませんでした。担当の先生にご相談ください（DB-ROLE）。'
      : '教材を表示できませんでした。担当の先生にご相談ください（DB-HOME）。';
    if (!loginError || !loginError.isConnected) showLogin(role, message);
    else loginError.textContent = message;
    if (selection) {
      document.getElementById('login-grade').value = selection.grade;
      document.getElementById('login-class').value = selection.class;
      document.getElementById('login-number').value = selection.number;
    }
    document.getElementById('pw-input')?.focus();
  } finally {
    loginPending = false;
  }
}


async function logout() {
  if (state.screen === 'logout') return;
  state.screen = 'logout';
  rememberLogin(null);
  state.role = null;
  state.student = null;
  render('<div class="page-center"><p>ログアウト中…</p></div>');
  try { await A.signOut(A.auth); }
  finally { location.reload(); }
}
// ===== 苦手単語・ミッション =====
const weakWords = new Map();
function getWeakWords() { return [...weakWords.values()]; }

function recordWeak(word) {
  const student = state.student;
  if (!student || !word?.en) return;
  const key = word.en.toLowerCase();
  weakWords.set(key, { en: word.en, ja: word.ja, n: (weakWords.get(key)?.n || 0) + 1 });
}


function weakCorrect(word) {
  if (!word?.en) return;
  const key = word.en.toLowerCase();
  const mistake = weakWords.get(key);
  if (mistake && --mistake.n <= 0) weakWords.delete(key);
}

const DAILY_GOAL = 20;
const DAILY_BONUS = 15;
const daily = { count: 0, rewarded: false };

function bumpDaily() {
  if (!state.student) return;
  daily.count++;
  if (daily.count >= DAILY_GOAL && !daily.rewarded) {
    daily.rewarded = true;
    addPoints(state.student.id, DAILY_BONUS);
    toast('🎯 この回のミッション達成！ +' + DAILY_BONUS + 'pt', 3000);
    playSfx('win');
  }
}
// ===== 苦手単語だけ練習 =====
window.showWeakMenu = () => {
  const weak = getWeakWords();
  if (weak.length === 0) { toast('苦手な単語はないよ！すごい！🎉', 2500); return; }
  render(`
    ${header()}
    <div class="container" style="max-width:560px">
      <div class="card">
        <h2 style="color:#ef4444;margin-bottom:4px">💪 苦手な単語だけ練習</h2>
        <p style="color:var(--muted);margin-bottom:16px">まちがえた単語 ${weak.length}語 に挑戦！正解すればリストから消えるよ</p>
        <div style="display:flex;flex-wrap:wrap;gap:6px;margin-bottom:20px">
          ${weak.slice(0, 30).map(w => `<span style="background:#fef2f2;color:#b91c1c;border-radius:8px;padding:4px 10px;font-size:.85rem;font-weight:600">${escapeHtml(w.en)}</span>`).join('')}
          ${weak.length > 30 ? `<span style="color:var(--muted)">…ほか${weak.length - 30}語</span>` : ''}
        </div>
        <div style="display:grid;gap:10px">
          <button class="btn-primary" data-click="typeWeak">✏️ タイピングで練習</button>
          ${weak.length >= 2 ? `<button class="btn-primary" style="background:linear-gradient(135deg,#7c3aed,#c026d3)" data-click="quizWeak">🧠 4択テストで練習</button>` : ''}
          <button class="btn-secondary" data-click="showHome">← 戻る</button>
        </div>
      </div>
    </div>
  `);
};

// --- ホーム ---
function showHome() {
  if (!state.student) return;
  state.screen = 'home';
  const s = state.student;
  const rank = getRank(s.points);
  const next = getNextRank(s.points);
  const prog = rankProgress(s.points);

  const dailyPct = Math.min(100, Math.round(daily.count / DAILY_GOAL * 100));
  const weakCount = weakWords.size;
  render(`
    ${header()}
    <div class="container">
      <div class="profile-bar">
        <div>
          <div class="name">${rank.emoji} ${profileLabel(s)}</div>
          <div class="rank-badge">${rank.name}</div>
        </div>
        <div class="progress-wrap">
          <div class="progress-label">
            ${next ? `次のランクまで ${next.min - s.points}pt` : '最高ランク達成！🎉'}
          </div>
          <div class="progress-bar"><div class="progress-fill" style="width:${prog}%"></div></div>
        </div>
        <div class="pts">${s.points} pt</div>
      </div>

      <div style="display:flex;gap:12px;flex-wrap:wrap;margin-bottom:16px">
        <div style="flex:2;min-width:220px;background:white;border-radius:12px;padding:12px 16px;box-shadow:var(--shadow)">
          <div style="display:flex;justify-content:space-between;font-size:.85rem;margin-bottom:6px">
            <span style="font-weight:700">🎯 この回のミッション：${DAILY_GOAL}問正解</span>
            <span style="color:${daily.rewarded ? 'var(--success)' : 'var(--muted)'};font-weight:700">
              ${daily.rewarded ? `達成！ +${DAILY_BONUS}pt 🎉` : `${daily.count} / ${DAILY_GOAL}`}
            </span>
          </div>
          <div class="progress-bar"><div class="progress-fill" style="width:${dailyPct}%;background:linear-gradient(90deg,#f59e0b,#ef4444)"></div></div>
        </div>
      </div>

      <h3 style="margin-bottom:14px;color:var(--muted)">何をやる？</h3>
      <div class="menu-grid">
        <div class="menu-card" data-click="showLessonSelect" data-arg="typing-hint">
          <div class="icon">✏️</div>
          <h3>タイピング練習</h3>
          <p>頭文字を見ながら英単語を打とう</p>
        </div>
        <div class="menu-card" data-click="showLessonSelect" data-arg="typing">
          <div class="icon">⌨️</div>
          <h3>タイピング実践</h3>
          <p>ヒントなしで英単語を打とう</p>
        </div>
        <div class="menu-card" data-click="showLessonSelect" data-arg="quiz">
          <div class="icon">🧠</div>
          <h3>ミニテスト</h3>
          <p>4択で意味を当てよう</p>
        </div>
        <div class="menu-card" data-click="showLessonSelect" data-arg="shooter">
          <div class="icon">🎯</div>
          <h3>ワードシューター</h3>
          <p>飛んでくる英単語を撃ち抜け！</p>
        </div>
        <div class="menu-card" data-click="showLessonSelect" data-arg="memory">
          <div class="icon">🎴</div>
          <h3>神経衰弱</h3>
          <p>英語と日本語をマッチさせよう</p>
        </div>
        <div class="menu-card" data-click="showLessonSelect" data-arg="pop">
          <div class="icon">🃏</div>
          <h3>POP ゲーム</h3>
          <p>グループで遊べるカードゲーム</p>
        </div>
        <div class="menu-card" data-click="startPattern">
          <div class="icon">🧩</div>
          <h3>文型パズル</h3>
          <p>カードを並べて英文の「型」を作ろう</p>
        </div>
        <div class="menu-card" data-click="showWeakMenu" style="${weakCount > 0 ? 'border:2px solid #fca5a5' : ''}">
          <div class="icon">💪</div>
          <h3>苦手な単語だけ練習</h3>
          <p>${weakCount > 0 ? `まちがえた ${weakCount}語 をやっつけよう！` : 'まちがえた単語がここにたまるよ'}</p>
        </div>
        <div class="menu-card" data-click="showMyRecords">
          <div class="icon">🏆</div>
          <h3>この回の記録</h3>
          <p>自分のポイントと自己ベストを見る</p>
        </div>
        <button type="button" class="menu-card" data-click="showStudentBoard" style="font:inherit;color:inherit">
          <span class="icon" aria-hidden="true">📋</span>
          <strong style="display:block;font-size:1.05rem;margin-bottom:6px">掲示板</strong>
          <p>先生からの連絡を見る</p>
        </button>
      </div>
    </div>
  `);
}

// --- レッスン選択（複数選択対応） ---
let selectedLessons = [];
let activityType = '';

const ACTIVITY_LABELS = {
  'typing':      'タイピング実践',
  'typing-hint': 'タイピング練習',
  'quiz':        'ミニテスト',
  'shooter':     'ワードシューター',
  'memory':      '神経衰弱',
  'pop':         'POPゲーム',
};

function showLessonSelect(type) {
  activityType = type;
  selectedLessons = [];
  const label = ACTIVITY_LABELS[type] || type;
  render(`
    ${header()}
    <div class="container" style="max-width:560px">
      <div class="card">
        <h2 style="color:var(--primary);margin-bottom:4px">${label}</h2>
        <p style="color:var(--muted);margin-bottom:4px">${state.student.grade} ${state.student.class} のレッスンを選んでね</p>
        <p style="color:var(--accent);font-size:.85rem;margin-bottom:16px">複数選択OK！タップで選択／解除</p>
        <div class="form-group">
          <label>レッスン</label>
          <div class="select-grid">
            ${CONFIG.lessons.map(l => `<button class="select-btn" data-click="toggleLesson" data-arg="${escapeHtml(l)}">${l}</button>`).join('')}
          </div>
        </div>
        <div id="lesson-count" style="text-align:center;color:var(--muted);font-size:.85rem;margin-bottom:12px"></div>
        <div style="display:flex;gap:10px">
          <button class="btn-secondary" style="flex:1" data-click="showHome">← 戻る</button>
          <button class="btn-primary" style="flex:2" data-click="startActivity">スタート！</button>
        </div>
        <p id="lesson-error" style="color:#ef4444;margin-top:10px;font-size:.9rem;min-height:18px"></p>
      </div>
    </div>
  `);
}

window.toggleLesson = (l, btn) => {
  const idx = selectedLessons.indexOf(l);
  if (idx === -1) { selectedLessons.push(l); btn.classList.add('active'); }
  else            { selectedLessons.splice(idx, 1); btn.classList.remove('active'); }
  const el = document.getElementById('lesson-count');
  if (el) el.textContent = selectedLessons.length > 0 ? `${selectedLessons.length}レッスン選択中` : '';
};

window.startActivity = async () => {
  try {
    const errEl = document.getElementById('lesson-error');
    if (selectedLessons.length === 0) {
      if (errEl) errEl.textContent = 'レッスンを選んでください';
      return;
    }
    if (errEl) errEl.textContent = '読み込み中…';

    // 全レッスンを同時に取得（1つ失敗しても他は生かす）
    const results = await Promise.all(
      selectedLessons.map(l =>
        getPracticeWords(state.student.grade, state.student.class, l).catch(() => [])
      )
    );
    let words = [].concat(...results);

    if (words.length === 0) {
      if (errEl) errEl.textContent = '単語が登録されていません。先生に登録してもらおう！';
      return;
    }
    if (activityType === 'typing')           startTyping(words);
    else if (activityType === 'typing-hint') startTypingHint(words);
    else if (activityType === 'quiz')        startQuiz(words);
    else if (activityType === 'pop')         showPOPSetup(words);
    else if (activityType === 'memory')      startMemory(words);
    else if (activityType === 'shooter')     startShooter(words);
  } catch(e) {
    const msg = e?.message || String(e) || '不明なエラー';
    render(`
      ${header()}
      <div class="container" style="max-width:520px">
        <div class="card" style="border-left:4px solid #ef4444">
          <h3 style="color:#ef4444">エラーが発生しました</h3>
          <p style="font-family:monospace;font-size:.85rem;background:#f1f5f9;padding:12px;border-radius:8px;margin:12px 0;word-break:break-all">${escapeHtml(msg)}</p>
          <button class="btn-primary" data-click="showHome">ホームへ戻る</button>
        </div>
      </div>
    `);
  }
};

// ===== 学年・レッスン・種目別の匿名ランキング =====
const RANK_LIMIT = 1000;
const RANK_TIME_MAX_MS = 3600000;

function rankSession(game, lessons, size, variant = 0) {
  const grade = CONFIG.grades.indexOf(state.student?.grade) + 1;
  const lesson = lessons.length === 1 ? CONFIG.lessons.indexOf(lessons[0]) + 1 : 0;
  const bucket = grade && lesson && Number.isInteger(size) && size >= 1 && size <= 999
    ? `g${grade}-l${lesson}-${game}-n${size}-v${variant}` : null;
  return { bucket, start: performance.now(), finished: false };
}

function finishRankedActivity(round, {
  title, emoji, retryAction = 'showLessonSelect', retryArg = '',
  eligible = true, timeMs, score,
}) {
  if (!round || round.finished) return;
  round.finished = true;
  const elapsed = Math.max(0, Math.floor(timeMs ?? (performance.now() - round.start)));
  const isScore = Number.isInteger(score);
  const value = isScore ? score : Math.floor(elapsed / 100);
  const validValue = isScore ? value >= 0 && value <= 1000000 : elapsed >= 100 && elapsed <= RANK_TIME_MAX_MS;
  const ranked = round.bucket && eligible && validValue;
  state.screen = 'practice-result';
  render(`
    <div class="page-center">
      <div class="card" style="text-align:center;width:min(100%,520px)">
        <div aria-hidden="true" style="font-size:2.5rem">${emoji}</div>
        <h2>${escapeHtml(title)}</h2>
        <p style="margin:16px 0 4px;color:var(--muted)">今回のタイム</p>
        <p style="font-size:2.5rem;font-weight:900;font-variant-numeric:tabular-nums">${formatMemTime(elapsed)}</p>
        <p id="practice-rank" role="status" style="font-weight:800;margin:12px 0 22px">${ranked ? '順位を確認中…' : '順位：対象外'}</p>
        <div style="display:flex;justify-content:center;gap:10px">
          <button class="btn-secondary" data-click="${escapeHtml(retryAction)}" data-arg="${escapeHtml(retryArg)}">もう一度</button>
          <button class="btn-primary" data-click="showHome">ホームへ</button>
        </div>
      </div>
    </div>
  `);
  if (!ranked) return;
  const status = document.getElementById('practice-rank');
  void (async () => {
    const attempts = F.collection(db, 'practiceRankings', round.bucket, 'attempts');
    // 学年・レッスン・種目・問題数は区分にのみ使用。記録本文は数値1個のみ。
    const faster = F.query(attempts, F.where('value', isScore ? '>' : '<', value), F.limit(RANK_LIMIT));
    const snap = await F.getCountFromServer(faster);
    await F.setDoc(F.doc(attempts), { value });
    const ahead = snap.data().count;
    if (status.isConnected) {
      const rank = ahead >= RANK_LIMIT ? '上位1000位圏外' : `${ahead + 1}位`;
      status.textContent = `順位：${rank}${isScore ? '（得点順）' : ''}`;
    }
  })().catch(() => {
    if (status.isConnected) status.textContent = '順位：取得できませんでした';
  });
}

// --- タイピング練習 ---
// Fisher-Yates（偏りのない本物のシャッフル）
function shuffle(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function startTyping(words) {
  startCountdown('タイピング実践', () => beginTyping(words));
}

function beginTyping(words) {
  state.screen = 'typing';
  const list = shuffle(words);
  state.typingState = { list, index: 0, correct: 0, wrong: 0, done: false, hintLevel: 0,
    rankRound: rankSession('typing', selectedLessons, list.length) };
  renderTyping();
}

function renderTyping() {
  const ts = state.typingState;
  if (ts.index >= ts.list.length) { showTypingResult(); return; }
  const word = ts.list[ts.index];
  const pct = Math.round((ts.index / ts.list.length) * 100);

  render(`
    ${header()}
    <div class="container">
      <div class="typing-area">
        <div class="typing-progress">
          <span>${ts.index + 1} / ${ts.list.length}</span>
          <span>✅ ${ts.correct}  ❌ ${ts.wrong}</span>
        </div>
        <div class="progress-bar" style="margin-bottom:16px">
          <div class="progress-fill" style="width:${pct}%"></div>
        </div>
        <div class="word-display">
          <div class="word-ja">${escapeHtml(word.ja)}</div>
          <div class="word-hint" id="hint-area"></div>
        </div>
        <div class="typing-feedback" id="feedback"></div>
        <div class="typing-input-wrap">
          <input class="typing-input" id="type-input" type="text"
            placeholder="英語でタイプしてね" autocomplete="off" autocorrect="off"
            spellcheck="false" data-input="checkTyping" data-keydown="handleTypingKey">
        </div>
        <div style="display:flex;gap:10px;justify-content:center">
          <button class="btn-secondary btn-sm" data-click="showHint">ヒント</button>
          <button class="btn-secondary btn-sm" data-click="skipWord">スキップ</button>
          <button class="btn-secondary btn-sm" data-click="showHome">やめる</button>
        </div>
      </div>
    </div>
  `);
  setTimeout(() => document.getElementById('type-input')?.focus(), 50);
}

window.checkTyping = () => {
  const ts = state.typingState;
  const word = ts.list[ts.index];
  const inp = document.getElementById('type-input');
  if (!inp) return;
  const val = inp.value.trim().toLowerCase();
  const target = word.en.toLowerCase();
  if (val === target) {
    inp.classList.add('correct');
    document.getElementById('feedback').textContent = '✨ 正解！';
    document.getElementById('feedback').className = 'typing-feedback ok';
    ts.correct++;
    playSfx('correct');
    speakWord(word.en);
    weakCorrect(word);
    bumpDaily();
    addPoints(state.student.id, CONFIG.points.typingCorrect);
    setTimeout(() => {
      ts.index++;
      ts.hintLevel = 0;
      renderTyping();
    }, 350);
  }
};

window.handleTypingKey = (e) => {
  if (e.key === 'Enter') {
    const ts = state.typingState;
    const word = ts.list[ts.index];
    const val = document.getElementById('type-input').value.trim().toLowerCase();
    if (val !== word.en.toLowerCase()) {
      const inp = document.getElementById('type-input');
      inp.classList.add('wrong');
      document.getElementById('feedback').textContent = `❌ 正解は「${word.en}」`;
      document.getElementById('feedback').className = 'typing-feedback ng';
      ts.wrong++;
      recordWeak(word);
      playSfx('wrong');
      setTimeout(() => {
        inp.classList.remove('wrong');
        inp.value = '';
        document.getElementById('feedback').textContent = '';
      }, 1200);
    }
  }
};

window.showHint = () => {
  const ts = state.typingState;
  const word = ts.list[ts.index];
  if (ts.hintLevel === undefined) ts.hintLevel = 0;

  const maxReveal = Math.min(3, word.en.length);
  if (ts.hintLevel === 0) {
    // 1回目：文字数のみ
    const el = document.getElementById('hint-area');
    if (el) el.textContent = `ヒント: ${'＿'.repeat(word.en.length)}（${word.en.length}文字）`;
    ts.hintLevel = 1;
  } else if (ts.hintLevel <= maxReveal) {
    // 2回目以降：1文字ずつ最大3文字まで
    const revealed = word.en.slice(0, ts.hintLevel);
    const hidden = '＿'.repeat(word.en.length - ts.hintLevel);
    const el = document.getElementById('hint-area');
    if (el) el.textContent = `ヒント: ${revealed}${hidden}（${word.en.length}文字）`;
    ts.hintLevel++;
  } else {
    const el = document.getElementById('hint-area');
    if (el) el.textContent = `ヒント: ${word.en.slice(0, maxReveal)}${'＿'.repeat(word.en.length - maxReveal)}（これ以上は出せないよ！）`;
  }
};

window.skipWord = () => {
  state.typingState.index++;
  state.typingState.hintLevel = 0;
  renderTyping();
};

function showTypingResult() {
  const ts = state.typingState;
  if (ts.rankRound.finished) return;
  const perfect = ts.correct === ts.list.length;
  if (perfect) addPoints(state.student.id, CONFIG.points.typingLesson);
  finishRankedActivity(ts.rankRound, {
    title: '練習おわり！', emoji: '⌨️', retryArg: 'typing', eligible: perfect,
  });
}

// --- タイピング練習（頭文字ヒント＋間違えたら1文字ずつ） ---
// ===== キーボード定義（JIS配列） =====
const KB_ROWS = [
  ['1','2','3','4','5','6','7','8','9','0','-','^'],
  ['Q','W','E','R','T','Y','U','I','O','P'],
  ['A','S','D','F','G','H','J','K','L'],
  ['Z','X','C','V','B','N','M'],
  [' '],
];

function buildKeyboardHTML(word, typed) {
  const typedUpper = typed.toUpperCase();
  const nextChar   = word.en[typed.length]?.toUpperCase() || '';
  return KB_ROWS.map(row => `
    <div class="th-kb-row">
      ${row.map(k => {
        const isNext  = k === nextChar;
        const isTyped = typedUpper.includes(k) && !isNext;
        const cls = isNext ? 'th-key next' : isTyped ? 'th-key typed' : 'th-key';
        return k === ' '
          ? `<div class="${cls}" style="width:6rem">スペース</div>`
          : `<div class="${cls}">${k}</div>`;
      }).join('')}
    </div>
  `).join('');
}

// ===== 単語の色分け表示（正しく打済=グレー / 誤り=赤 / 次=オレンジ / 残り=黒） =====
function buildWordColorHTML(word, typed) {
  return word.en.split('').map((ch, i) => {
    // 普通の半角空白はインライン要素間で折り畳まれてしまう。
    const text = ch === ' ' ? (i === typed.length ? '␣' : '&nbsp;') : escapeHtml(ch);
    if (i < typed.length) {
      const ok = typed[i].toLowerCase() === ch.toLowerCase();
      return `<span style="color:${ok ? '#94a3b8' : '#ef4444'}">${text}</span>`;
    } else if (i === typed.length) {
      return `<span style="color:#f97316;font-weight:900;text-decoration:underline">${text}</span>`;
    } else {
      return `<span style="color:#1e293b">${text}</span>`;
    }
  }).join(' ');
}

// ===== タイプした文字を表示（誤りは赤で表示） =====
function buildTypedRowHTML(word, typed) {
  if (!typed) return '<span style="color:#94a3b8;font-style:italic">ここに入力してね</span>';
  const spans = typed.split('').map((ch, i) => {
    const ok = word && i < word.en.length && ch.toLowerCase() === word.en[i].toLowerCase();
    return `<span style="color:${ok ? '#1e293b' : '#ef4444'};font-weight:700">${ch === ' ' ? '&nbsp;' : escapeHtml(ch)}</span>`;
  }).join(' ');
  return `${spans}<span class="th-cursor">|</span>`;
}

// ===== 効果音（Web Audio API）全アクティビティ共通 =====
let _audioCtx = null;
function _beep(freqFrom, freqTo, dur, type = 'sine', vol = 0.18, delay = 0) {
  try {
    if (!_audioCtx) _audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    const ctx  = _audioCtx;
    const osc  = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.connect(gain); gain.connect(ctx.destination);
    const t = ctx.currentTime + delay;
    osc.type = type;
    osc.frequency.setValueAtTime(freqFrom, t);
    if (freqTo !== freqFrom) osc.frequency.exponentialRampToValueAtTime(freqTo, t + dur);
    gain.gain.setValueAtTime(vol, t);
    gain.gain.exponentialRampToValueAtTime(0.001, t + dur);
    osc.start(t); osc.stop(t + dur);
  } catch(e) {}
}

// ===== サウンド設定（生徒が🔊/🔇で切替、端末に記憶） =====
window._sfxMuted = localStorage.getItem('eitanMuted') === '1';
window.toggleMute = () => {
  window._sfxMuted = !window._sfxMuted;
  localStorage.setItem('eitanMuted', window._sfxMuted ? '1' : '0');
  const btn = document.getElementById('mute-btn');
  if (btn) btn.textContent = window._sfxMuted ? '🔇' : '🔊';
  toast(window._sfxMuted ? 'サウンドOFF' : 'サウンドON', 1200);
};

// kind: type/correct/wrong/select/match/pop/hit/miss/win
function playSfx(kind = 'type') {
  if (window._sfxMuted) return;
  switch (kind) {
    case 'countdown': _beep(520, 520, 0.09, 'sine', 0.20); break;
    case 'start':     _beep(660, 990, 0.16, 'sine', 0.24); break;
    case 'correct': _beep(880, 1320, 0.18, 'sine', 0.25); break;
    case 'wrong':   _beep(220, 140, 0.15, 'square', 0.16); break;
    case 'select':  _beep(520, 620, 0.06, 'triangle', 0.12); break;
    case 'match':   _beep(660, 990, 0.10, 'sine', 0.22); _beep(990, 1320, 0.12, 'sine', 0.20, 0.10); break;
    case 'pop':     _beep(180, 90, 0.22, 'sawtooth', 0.28); break;
    case 'hit':     _beep(1000, 500, 0.09, 'square', 0.18); _beep(500, 1200, 0.10, 'sine', 0.16, 0.05); break;
    case 'miss':    _beep(200, 120, 0.18, 'sawtooth', 0.18); break;
    case 'win':     _beep(660, 660, 0.12, 'sine', 0.22); _beep(880, 880, 0.12, 'sine', 0.22, 0.12); _beep(1320, 1320, 0.2, 'sine', 0.22, 0.24); break;
    default:        _beep(700, 400, 0.07, 'triangle', 0.12); break;
  }
}

// 旧名の互換（タイピングから呼ばれる）
function playTypeSound(kind = 'type') { playSfx(kind); }

function startTypingHint(words, lessons = [...selectedLessons]) {
  startCountdown('タイピング練習', () => beginTypingHint(words, lessons));
}

function beginTypingHint(words, lessons) {
  state.screen = 'typing-hint';
  // 同じ単語は1回だけ（複数レッスンの重複を除去）→ 1巡のみ
  const seen = new Set();
  const unique = words.filter(w => {
    const k = w.en.toLowerCase();
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  const list = shuffle(unique);
  state.typingHintState = {
    list, index: 0, correct: 0, wrong: 0,
    revealing: false, lastLen: 0,
    startTime: Date.now(),
    lesson: lessons.join('+') || '-',
    rankRound: rankSession('typing-hint', lessons, list.length),
  };
  // 経過タイム表示（200msごと更新）
  const ts = state.typingHintState;
  ts._timer = setInterval(() => {
    if (state.screen !== 'typing-hint' || state.typingHintState !== ts) { clearInterval(ts._timer); return; }
    const el = document.getElementById('th-timer');
    if (el) el.textContent = formatMemTime(Date.now() - ts.startTime);
  }, 200);
  renderTypingHint();
}

function renderTypingHint() {
  const ts = state.typingHintState;
  if (ts.index >= ts.list.length) { showTypingHintResult(); return; }
  const word = ts.list[ts.index];
  ts.lastLen = 0;
  ts.lastGood = '';
  ts.misTyped = false;

  const currentTyped = ''; // 新しい単語では常に空からスタート

  render(`
    <style>
      .th-wrap {
        position: fixed; inset: 0;
        background: linear-gradient(160deg, #c62828 0%, #e57373 55%, #f48fb1 100%);
        display: flex; flex-direction: column;
        font-family: 'Hiragino Sans','Meiryo',sans-serif;
        overflow: hidden;
      }
      .th-header {
        display: flex; justify-content: space-between; align-items: flex-start;
        padding: 14px 18px 0;
      }
      .th-counter {
        font-size: 2rem; font-weight: 900; color: white;
        text-shadow: 2px 2px 0 rgba(0,0,0,.3);
        font-family: 'Impact','Arial Black',sans-serif; letter-spacing: 2px;
      }
      .th-card {
        background: white; border-radius: 18px;
        margin: 10px 14px 6px; padding: 16px 20px 12px;
        box-shadow: 0 6px 24px rgba(0,0,0,.2); text-align: center;
      }
      .th-word-color {
        font-size: 1.4rem; font-family: 'Courier New',monospace;
        letter-spacing: 4px; margin-bottom: 6px; font-weight: 700;
        white-space: nowrap;
      }
      .th-word-ja { font-size: 1.4rem; font-weight: 800; color: #1e293b; margin-bottom: 8px; }
      .th-typed-row {
        font-size: 1.1rem; font-family: 'Courier New',monospace;
        letter-spacing: 4px; min-height: 28px; color: #1e293b; font-weight: 700;
      }
      .th-cursor {
        display: inline-block; color: #f97316; font-weight: 900;
        animation: th-blink .7s step-end infinite;
      }
      @keyframes th-blink { 0%,100%{opacity:1} 50%{opacity:0} }
      .th-keyboard { padding: 2px 10px 0; flex: 1; }
      .th-kb-row { display: flex; justify-content: center; gap: 4px; margin-bottom: 4px; }
      .th-key {
        display: flex; align-items: center; justify-content: center;
        background: rgba(255,255,255,.82); border-radius: 7px;
        font-size: .72rem; font-weight: 800; color: #374151;
        box-shadow: 0 3px 0 rgba(0,0,0,.22);
        min-width: 32px; height: 36px; padding: 0 4px;
        transition: background .1s;
      }
      .th-key.next {
        background: linear-gradient(135deg,#fb923c,#f97316);
        color: white; box-shadow: 0 3px 0 rgba(180,70,0,.5);
        transform: translateY(-2px);
      }
      .th-key.typed { background: rgba(255,255,255,.35); color: rgba(255,255,255,.6); }
      /* スマホ：キーを画面幅に合わせて伸縮させ、見切れを防ぐ */
      @media (max-width: 520px) {
        .th-keyboard { padding: 2px 4px 0; }
        .th-kb-row { gap: 3px; margin-bottom: 3px; }
        .th-key {
          min-width: 0; flex: 1; max-width: 34px;
          height: 32px; font-size: .6rem; padding: 0 1px;
          border-radius: 5px; box-shadow: 0 2px 0 rgba(0,0,0,.22);
        }
        .th-word-color { font-size: 1.15rem; letter-spacing: 2px; }
        .th-word-ja { font-size: 1.15rem; }
        .th-card { margin: 8px 10px 4px; padding: 12px 12px 10px; }
        .th-counter { font-size: 1.4rem; }
      }
      .th-input-area { display: flex; justify-content: center; padding: 8px 14px 4px; }
      /* font-size:16px以上でiOSの自動ズームを防ぐ。見える入力欄でスマホでも一発でキーボードが開く */
      #type-input {
        width: 100%; max-width: 320px; padding: 12px 16px; border: none; border-radius: 12px;
        font-size: 16px; font-weight: 700; text-align: center; letter-spacing: 2px;
        outline: none; background: rgba(255,255,255,.95); color: #1e293b;
        box-shadow: 0 3px 10px rgba(0,0,0,.15);
      }
      .th-skip {
        background: rgba(255,255,255,.25); border: 2px solid rgba(255,255,255,.5);
        color: white; border-radius: 10px; padding: 7px 12px;
        font-size: .82rem; font-weight: 700; cursor: pointer;
      }
      .th-quit {
        background: transparent; border: none; color: rgba(255,255,255,.7);
        font-size: .8rem; cursor: pointer; padding: 6px 10px;
      }
    </style>
    <div class="th-wrap" data-click="focusTyping">
      <div class="th-header">
        <div class="th-counter" id="th-progress">${ts.index + 1}/${ts.list.length}</div>
        <div style="display:flex;gap:8px;align-items:center;flex-direction:column">
          <div class="th-counter" id="th-timer" style="font-size:1.5rem">${formatMemTime(Date.now() - ts.startTime)}</div>
          <div style="display:flex;gap:8px">
            <button class="th-skip" data-click="skipTypingHint">スキップ</button>
            <button class="th-quit" data-click="showHome">✕</button>
          </div>
        </div>
        <div class="th-counter" id="th-correct">${ts.correct}</div>
      </div>
      <div class="th-card">
        <div class="th-word-color" id="word-color-area" style="${wordFitStyle(word)}">${buildWordColorHTML(word, currentTyped)}</div>
        <div class="th-word-ja" id="word-ja-area">${escapeHtml(word.ja)}</div>
        <div class="th-typed-row" id="typed-row-area">${buildTypedRowHTML(word, currentTyped)}</div>
      </div>
      <div class="th-input-area">
        <input id="type-input" type="text" inputmode="latin"
          autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false"
          placeholder="ここをタップして入力"
          data-input="checkTypingHint" data-keydown="handleTypingHintKey">
      </div>
      <div class="th-keyboard" id="keyboard-area">
        ${buildKeyboardHTML(word, currentTyped)}
      </div>
    </div>
  `);
  setTimeout(() => document.getElementById('type-input')?.focus(), 50);
}

// 長い単語は文字を少し小さくして1行に収める
function wordFitStyle(word) {
  const n = word.en.length;
  if (n >= 13) return 'font-size:.85rem;letter-spacing:1px';
  if (n >= 10) return 'font-size:1rem;letter-spacing:2px';
  return '';
}

// 画面を作り直さずに次の単語へ差し替える（スマホのキーボードが閉じない）
function advanceTypingHint() {
  const ts = state.typingHintState;
  ts.index++;
  ts.revealing = false;
  if (ts.index >= ts.list.length) { showTypingHintResult(); return; }

  const word = ts.list[ts.index];
  ts.lastLen = 0;
  ts.lastGood = '';
  ts.misTyped = false;

  const inp = document.getElementById('type-input');
  if (inp) { inp.readOnly = false; inp.value = ''; inp.focus(); }

  const wordColorArea = document.getElementById('word-color-area');
  if (wordColorArea) {
    wordColorArea.style.cssText = wordFitStyle(word);
    wordColorArea.innerHTML = buildWordColorHTML(word, '');
  }
  const jaArea = document.getElementById('word-ja-area');
  if (jaArea) jaArea.textContent = word.ja;
  const typedRowArea = document.getElementById('typed-row-area');
  if (typedRowArea) typedRowArea.innerHTML = buildTypedRowHTML(word, '');
  const kbArea = document.getElementById('keyboard-area');
  if (kbArea) kbArea.innerHTML = buildKeyboardHTML(word, '');
  const prog = document.getElementById('th-progress');
  if (prog) prog.textContent = `${ts.index + 1}/${ts.list.length}`;
  const corr = document.getElementById('th-correct');
  if (corr) corr.textContent = ts.correct;
}

window.checkTypingHint = () => {
  const ts = state.typingHintState;
  if (ts.revealing) return;
  const word = ts.list[ts.index];
  const inp  = document.getElementById('type-input');
  if (!inp) return;
  let raw      = inp.value.trimStart();
  let val      = raw.toLowerCase();
  const target = word.en.toLowerCase();

  // ❌ 間違った文字は入力させない（直前の正しい状態に戻す）
  if (val && !target.startsWith(val)) {
    playSfx('wrong');
    if (!ts.misTyped) {           // この単語で初めてのミスだけ記録
      ts.misTyped = true;
      ts.wrong++;
      recordWeak(word);
    }
    raw = ts.lastGood || '';
    val = raw.toLowerCase();
    inp.value = raw;
  } else {
    ts.lastGood = raw;            // 正しい途中経過を保存
  }

  // バックスペース（削除）判定
  const isDelete = raw.length < (ts.lastLen || 0);
  ts.lastLen = raw.length;

  // リアルタイムUI更新
  const kbArea        = document.getElementById('keyboard-area');
  const wordColorArea = document.getElementById('word-color-area');
  const typedRowArea  = document.getElementById('typed-row-area');
  if (kbArea)        kbArea.innerHTML        = buildKeyboardHTML(word, raw);
  if (wordColorArea) wordColorArea.innerHTML = buildWordColorHTML(word, raw);
  if (typedRowArea)  typedRowArea.innerHTML  = buildTypedRowHTML(word, raw);

  // 正解
  if (val === target) {
    playTypeSound('correct');
    speakWord(word.en);   // 発音を聞いて定着
    weakCorrect(word);
    bumpDaily();
    ts.correct++;
    ts.revealing = true;
    inp.readOnly = true;  // disabledと違いフォーカスが外れない（スマホ対策）
    addPoints(state.student.id, CONFIG.points.typingCorrect); // 即時・待たない
    setTimeout(() => advanceTypingHint(), 350);
    return;
  }

  // バックスペースは無音
  if (isDelete) return;

  // 直前に打った文字が正しいかで音を変える
  const lastIdx = raw.length - 1;
  const wrong = lastIdx >= 0 && raw[lastIdx].toLowerCase() !== (target[lastIdx] || '').toLowerCase();
  playTypeSound(wrong ? 'wrong' : 'type');
};

window.handleTypingHintKey = (e) => {
  if (e.key !== 'Enter') return;
  const ts = state.typingHintState;
  if (ts.revealing) return;
  const word = ts.list[ts.index];
  const val  = document.getElementById('type-input')?.value.trim().toLowerCase();
  if (val === word.en.toLowerCase()) return; // 正解は checkTypingHint 側で処理

  // 不正解 → 正解を表示してから次へ
  ts.wrong++;
  ts.revealing = true;
  recordWeak(word);
  playTypeSound('wrong');

  const inp = document.getElementById('type-input');
  if (inp) inp.readOnly = true;
  const wordColorArea = document.getElementById('word-color-area');
  const typedRowArea  = document.getElementById('typed-row-area');
  if (wordColorArea) {
    wordColorArea.textContent = word.en;
  }
  if (typedRowArea) {
    typedRowArea.innerHTML = `<span style="color:#ef4444;font-weight:800">正解: ${escapeHtml(word.en)}</span>`;
  }

  setTimeout(() => advanceTypingHint(), 1600);
};

const TYPING_SKIP_PENALTY_SEC = 180; // スキップ1回につき+3分

window.skipTypingHint = () => {
  const ts = state.typingHintState;
  ts.skips = (ts.skips || 0) + 1;
  toast('⏱ スキップ +3分', 1500);
  advanceTypingHint();
};

function showTypingHintResult() {
  const ts = state.typingHintState;
  if (ts.rankRound.finished) return;
  clearInterval(ts._timer);
  const timeMs = Date.now() - ts.startTime + (ts.skips || 0) * TYPING_SKIP_PENALTY_SEC * 1000;
  const perfect = ts.correct === ts.list.length && !ts.skips;
  if (perfect) addPoints(state.student.id, CONFIG.points.typingLesson);
  savePersonalBest('typing', { timeSec: timeMs / 1000, total: ts.list.length, correct: ts.correct });
  playSfx('win');
  finishRankedActivity(ts.rankRound, {
    title: '練習おわり！', emoji: '✏️', retryArg: 'typing-hint', timeMs, eligible: perfect,
  });
}

// --- ミニテスト ---
function startQuiz(words, lessons = [...selectedLessons]) {
  startCountdown('ミニテスト', () => beginQuiz(words, lessons));
}

function beginQuiz(words, lessons) {
  state.screen = 'quiz';
  const list = shuffle(words);
  state.quizState = { list, index: 0, correct: 0, answered: false,
    rankRound: rankSession('quiz', lessons, list.length) };
  renderQuiz();
}

function renderQuiz() {
  const qs = state.quizState;
  if (qs.index >= qs.list.length) { clearQuizKeys(); showQuizResult(); return; }
  qs.answered = false;
  const word = qs.list[qs.index];

  // 不正解の選択肢を3つ作る（意味が重複しないように）
  const others = shuffle(qs.list.filter(w => w.ja !== word.ja)).slice(0, 3).map(w => w.ja);
  const choices = shuffle([word.ja, ...others]);
  const pct = Math.round((qs.index / qs.list.length) * 100);
  const attr = escapeHtml;

  render(`
    ${header()}
    <div class="container" style="max-width:560px">
      <div class="typing-progress">
        <span>${qs.index + 1} / ${qs.list.length}</span>
        <span>✅ ${qs.correct}</span>
      </div>
      <div class="progress-bar" style="margin-bottom:16px">
        <div class="progress-fill" style="width:${pct}%;background:linear-gradient(90deg,#7c3aed,#c026d3)"></div>
      </div>
      <div class="quiz-question">
        <p style="color:var(--muted);margin-bottom:8px">意味は？</p>
        <div class="q-word">${escapeHtml(word.en)}</div>
      </div>
      <div class="quiz-choices">
        ${choices.map((c, i) => `<button class="choice-btn" data-idx="${i}" data-ja="${attr(c)}" data-click="answerQuiz">
          <span style="display:inline-block;min-width:22px;height:22px;line-height:22px;border-radius:6px;background:#ede9fe;color:#7c3aed;font-size:.8rem;margin-right:8px">${i + 1}</span>${escapeHtml(c)}</button>`).join('')}
      </div>
      <div id="quiz-feedback" style="text-align:center;font-weight:700;min-height:28px;margin-bottom:12px;font-size:1.05rem"></div>
      <p style="text-align:center;color:var(--muted);font-size:.8rem">キーボードの 1〜4 でも答えられるよ</p>
    </div>
  `);
  setupQuizKeys();
}

function setupQuizKeys() {
  clearQuizKeys();
  window._quizKeys = (e) => {
    const n = parseInt(e.key, 10);
    if (n >= 1 && n <= 4) {
      const b = document.querySelector(`.choice-btn[data-idx="${n - 1}"]`);
      if (b && !b.disabled) b.click();
    }
  };
  document.addEventListener('keydown', window._quizKeys);
}
function clearQuizKeys() {
  if (window._quizKeys) { document.removeEventListener('keydown', window._quizKeys); window._quizKeys = null; }
}

window.answerQuiz = async (btn) => {
  const qs = state.quizState;
  if (qs.answered) return;
  qs.answered = true;
  const word   = qs.list[qs.index];
  const chosen = btn.dataset.ja;
  document.querySelectorAll('.choice-btn').forEach(b => b.disabled = true);
  const fb = document.getElementById('quiz-feedback');
  const isCorrect = chosen === word.ja;

  speakWord(word.en); // 正誤にかかわらず発音を聞く
  if (isCorrect) {
    btn.classList.add('selected-correct');
    fb.textContent = '✨ 正解！';
    fb.style.color = 'var(--success)';
    qs.correct++;
    playSfx('correct');
    weakCorrect(word);
    bumpDaily();
    addPoints(state.student.id, CONFIG.points.quizCorrect);
  } else {
    btn.classList.add('selected-wrong');
    fb.textContent = `❌ 正解は「${word.ja}」`;
    fb.style.color = 'var(--danger)';
    playSfx('wrong');
    recordWeak(word);
    document.querySelectorAll('.choice-btn').forEach(b => {
      if (b.dataset.ja === word.ja) b.classList.add('show-correct');
    });
  }
  setTimeout(() => nextQuiz(), isCorrect ? 900 : 1700);
};

window.nextQuiz = () => {
  clearQuizKeys();
  state.quizState.index++;
  renderQuiz();
};

function showQuizResult() {
  const qs = state.quizState;
  if (qs.rankRound.finished) return;
  clearQuizKeys();
  playSfx('win');
  const perfect = qs.correct === qs.list.length;
  if (perfect) addPoints(state.student.id, CONFIG.points.quizPerfect);
  finishRankedActivity(qs.rankRound, {
    title: 'テスト終了！', emoji: '🧠', retryArg: 'quiz', eligible: perfect,
  });
}

// --- 自分の記録 ---
function showMyRecords() {
  const student = state.student;
  if (!student) return;
  state.screen = 'records';
  const labels = { typing: 'タイピング（1語平均）', memory: '神経衰弱', pattern: '文型パズル' };
  const bests = [...personalBests].map(([kind, record]) => personalBestLine(record, labels[kind], kind === 'typing'));
  render(`
    ${header()}
    <div class="container" style="max-width:520px">
      <div class="card">
        <h2>🏅 この回の記録</h2>
        <p>${profileLabel(student)} ／ ${student.points} pt</p>
        ${bests.join('') || '<p>自己ベストの記録はまだありません。</p>'}
        <p>ポイントと練習記録は、画面を閉じると消えます。</p>
        <button class="btn-secondary" data-click="showHome">ホームへ</button>
      </div>
    </div>
  `);
}
// ===== ワードシューター（1問ずつ方式・西部劇テーマ） =====
const SHOOTER_LIVES        = 3;
const SHOOTER_TOTAL_TARGETS = 9; // 画面に並ぶ的の総数（3列×3行）
const SHOOTER_COLS         = 3;
const SHOOTER_COL_POS      = [0.17, 0.5, 0.83]; // 列の位置（2列目=画面中央）
const TARGET_COLORS = ['#fbbf24','#f87171','#34d399','#60a5fa','#a78bfa','#f472b6','#fb923c','#4ade80'];

function startShooter(words) {
  if (words.length < 3) { toast('単語が3語以上必要です'); showHome(); return; }
  startCountdown('ワードシューター', () => beginShooter(words));
}

function beginShooter(words) {
  state.screen = 'shooter';
  state.shooterState = {
    words: shuffle([...words]),
    wordIndex: 0,       // 現在の問題インデックス
    answered: 0,        // 正解した数
    score: 0,
    lives: SHOOTER_LIVES,
    hits: 0,
    misses: 0,
    noMiss: true,
    running: true,
    targets: [],
    _interval: null,
    timeLeft: 90,
    rankRound: rankSession('shooter', selectedLessons, words.length),
  };
  buildShooterUI();
  buildShooterTargets();
  startShooterTimer();
}

function buildShooterUI() {
  // 西部劇フルスクリーンUI
  app.innerHTML = `
    <div id="sh-wrap" style="
      position:fixed;inset:0;overflow:hidden;user-select:none;cursor:crosshair;
      background:linear-gradient(180deg,
        #87CEEB 0%, #87CEEB 30%,
        #E8A44A 30%, #E8A44A 55%,
        #C8873A 55%, #C8873A 70%,
        #8B5E3C 70%, #8B5E3C 100%
      );
    ">
      <!-- 空の雲 -->
      <div style="position:absolute;top:4%;left:8%;font-size:2.5rem;opacity:.7;pointer-events:none">☁️</div>
      <div style="position:absolute;top:6%;left:55%;font-size:3rem;opacity:.6;pointer-events:none">☁️</div>
      <div style="position:absolute;top:2%;left:30%;font-size:2rem;opacity:.5;pointer-events:none">☁️</div>
      <!-- 太陽 -->
      <div style="position:absolute;top:3%;right:12%;font-size:3rem;pointer-events:none">☀️</div>
      <!-- サボテン -->
      <div style="position:absolute;bottom:2%;left:3%;font-size:3rem;pointer-events:none;z-index:2">🌵</div>
      <div style="position:absolute;bottom:2%;right:3%;font-size:3.5rem;pointer-events:none;z-index:2">🌵</div>
      <div style="position:absolute;bottom:2%;left:18%;font-size:2rem;pointer-events:none;z-index:2">🌵</div>
      <!-- 小屋 -->
      <div style="position:absolute;bottom:5%;left:40%;font-size:4rem;pointer-events:none">🏚️</div>

      <!-- HUD -->
      <div style="position:absolute;top:0;left:0;right:0;z-index:30;
        background:linear-gradient(180deg,rgba(0,0,0,.65),transparent);
        padding:10px 16px 18px;display:flex;align-items:center;justify-content:space-between">
        <div style="display:flex;align-items:center;gap:10px">
          <div id="sh-lives" style="font-size:1.3rem"></div>
          <div id="sh-score" style="color:#fbbf24;font-weight:900;font-size:1.2rem;
            text-shadow:0 0 8px #fbbf24;font-family:monospace">0</div>
        </div>
        <div style="text-align:center">
          <div id="sh-progress" style="color:#fde68a;font-size:.8rem;font-weight:700;letter-spacing:1px"></div>
          <div id="sh-timer" style="font-size:1.8rem;font-weight:900;color:white;
            text-shadow:0 2px 6px rgba(0,0,0,.6);min-width:44px"></div>
        </div>
        <button data-click="stopShooter" style="background:rgba(255,255,255,.2);color:white;
          border:2px solid rgba(255,255,255,.3);border-radius:8px;padding:6px 14px;
          font-size:.85rem;cursor:pointer">終了</button>
      </div>

      <!-- お題バナー -->
      <div style="position:absolute;top:62px;left:0;right:0;z-index:30;text-align:center;pointer-events:none">
        <div style="display:inline-block;
          background:linear-gradient(135deg,#92400e,#b45309);
          border:3px solid #fbbf24;border-radius:12px;padding:8px 28px;
          box-shadow:0 4px 16px rgba(0,0,0,.4)">
          <div style="font-size:.72rem;color:#fde68a;letter-spacing:2px;margin-bottom:2px">🤠 この意味の英単語を撃て！</div>
          <div id="sh-target" style="font-size:1.6rem;font-weight:900;color:white;
            text-shadow:0 2px 4px rgba(0,0,0,.5)"></div>
        </div>
      </div>

      <!-- 的フィールド -->
      <div id="sh-field" style="position:absolute;inset:0;z-index:10"></div>

      <!-- エフェクト層 -->
      <div id="sh-fx" style="position:absolute;inset:0;pointer-events:none;z-index:40"></div>

      <!-- 照準 -->
      <div id="sh-crosshair" style="position:fixed;width:44px;height:44px;pointer-events:none;
        z-index:50;transform:translate(-50%,-50%);display:none">
        <svg viewBox='0 0 44 44' fill='none' xmlns='http://www.w3.org/2000/svg'>
          <circle cx='22' cy='22' r='10' stroke='white' stroke-width='2.5' stroke-dasharray='4 2'/>
          <circle cx='22' cy='22' r='3' fill='white'/>
          <line x1='22' y1='2' x2='22' y2='10' stroke='white' stroke-width='2.5' stroke-linecap='round'/>
          <line x1='22' y1='34' x2='22' y2='42' stroke='white' stroke-width='2.5' stroke-linecap='round'/>
          <line x1='2' y1='22' x2='10' y2='22' stroke='white' stroke-width='2.5' stroke-linecap='round'/>
          <line x1='34' y1='22' x2='42' y2='22' stroke='white' stroke-width='2.5' stroke-linecap='round'/>
        </svg>
      </div>
    </div>
  `;

  // 照準追従
  const crosshair = document.getElementById('sh-crosshair');
  document.getElementById('sh-wrap').addEventListener('mousemove', e => {
    crosshair.style.display = 'block';
    crosshair.style.left = e.clientX + 'px';
    crosshair.style.top  = e.clientY + 'px';
  });
}

// 的を全部配置（ゲーム開始時のみ呼ぶ）
function buildShooterTargets() {
  const ss    = state.shooterState;
  const field = document.getElementById('sh-field');
  if (!field) return;
  field.innerHTML = '';
  ss.targets = [];

  const W = window.innerWidth;
  const H = window.innerHeight;
  const topOff = 148, botOff = 55;
  const availH = H - topOff - botOff;
  const total  = SHOOTER_TOTAL_TARGETS;
  const cols   = SHOOTER_COLS;
  const rows   = Math.ceil(total / cols);
  const cellW  = W / cols;
  const cellH  = availH / rows;
  const animals = ['🐄','🐔','🐷','🐎','🐑','🦆','🐇','🦎','🐓','🐑','🦌','🐂'];

  for (let idx = 0; idx < total; idx++) {
    const col = idx % cols;
    const row = Math.floor(idx / cols);
    // 2列目が画面中央、1・3列目は中央から等距離（全体をやや内側に寄せる）
    const cx  = W * (SHOOTER_COL_POS[col] ?? ((col + 0.5) / cols));
    const cy  = Math.max(topOff + 30, Math.min(H - botOff - 40, topOff + cellH * row + cellH / 2));
    const emoji = animals[idx % animals.length];

    const wrap = document.createElement('div');
    wrap.style.cssText = `position:absolute;left:${cx}px;top:${cy}px;transform:translate(-50%,-50%);
      text-align:center;cursor:crosshair;z-index:10;
      animation:shTargetIn .3s ${idx * 40}ms both cubic-bezier(.34,1.56,.64,1);`;

    const animalEl = document.createElement('div');
    animalEl.style.cssText = `font-size:2rem;line-height:1;pointer-events:none;`;
    animalEl.textContent = emoji;

    const isMobile = W < 520;
    const plate = document.createElement('div');
    plate.style.cssText = `background:linear-gradient(135deg,#fef3c7,#fde68a);
      border:2.5px solid #92400e;border-radius:8px;padding:${isMobile ? '4px 6px' : '5px 10px'};
      font-weight:900;font-size:${isMobile ? '.74rem' : '.88rem'};color:#78350f;
      box-shadow:2px 3px 8px rgba(0,0,0,.4);white-space:nowrap;min-width:${isMobile ? '48px' : '68px'};`;

    wrap.appendChild(animalEl);
    wrap.appendChild(plate);

    const t = { el: wrap, plate, alive: true, wordEn: '', cx };

    let touched = false;
    wrap.addEventListener('touchstart', e => {
      e.preventDefault(); e.stopPropagation();
      touched = true;
      hitShooterTarget(t, e.touches[0].clientX, e.touches[0].clientY);
    }, { passive: false });
    wrap.addEventListener('click', e => {
      e.stopPropagation();
      if (touched) { touched = false; return; }
      hitShooterTarget(t, e.clientX, e.clientY);
    });

    field.appendChild(wrap);
    ss.targets.push(t);
  }

  assignShooterWords(); // 各的に単語を割り当て
  updateShooterQuestion(); // お題表示
}

// 的に単語を割り当てる（正解1つ＋デコイ）
function assignShooterWords() {
  const ss = state.shooterState;
  if (!ss.running || ss.wordIndex >= ss.words.length) return;

  const currentWord = ss.words[ss.wordIndex];
  const wrongs = shuffle(ss.words.filter(w => w.en !== currentWord.en));
  const pool = [currentWord, ...wrongs];

  // 各的にシャッフルして単語を割り当て（正解が必ず1つ含まれる）
  const assignments = shuffle([
    currentWord,
    ...Array.from({ length: SHOOTER_TOTAL_TARGETS - 1 }, (_, i) =>
      wrongs[i % Math.max(1, wrongs.length)]
    )
  ]);

  const isMobile = window.innerWidth < 520;
  ss.targets.forEach((t, i) => {
    t.wordEn = assignments[i] ? assignments[i].en : wrongs[0].en;
    t.plate.textContent = t.wordEn;
    // 長い単語はスマホで文字を縮めて札を小さく
    if (isMobile) {
      t.plate.style.fontSize = t.wordEn.length >= 10 ? '.58rem' : t.wordEn.length >= 7 ? '.66rem' : '.74rem';
      t.plate.style.padding = '3px 4px';
    }
    t.alive = true;
    t.el.style.opacity = '1';
    t.el.style.pointerEvents = 'auto';
  });
  fixShooterOverflow();
}

// 札が画面の左右からはみ出さないよう、単語の幅に合わせて位置を補正
function fixShooterOverflow() {
  const ss = state.shooterState;
  if (!ss) return;
  const W = window.innerWidth;
  ss.targets.forEach(t => {
    const half = t.el.offsetWidth / 2;
    const x = Math.max(half + 4, Math.min(W - half - 4, t.cx));
    t.el.style.left = x + 'px';
  });
}

// お題（日本語）を更新
function updateShooterQuestion() {
  const ss = state.shooterState;
  if (!ss.running) return;
  const currentWord = ss.words[ss.wordIndex];
  const targetEl   = document.getElementById('sh-target');
  const progressEl = document.getElementById('sh-progress');
  if (targetEl) {
    targetEl.style.animation = 'none';
    targetEl.offsetHeight;
    targetEl.textContent = currentWord.ja;
    targetEl.style.animation = 'shTargetPop .3s ease';
  }
  if (progressEl) progressEl.textContent = `${ss.answered + 1} / ${ss.words.length}`;
}

function hitShooterTarget(targetObj, cx, cy) {
  const ss = state.shooterState;
  if (!ss || !ss.running || !targetObj.alive) return;

  const currentWord = ss.words[ss.wordIndex];
  if (!currentWord) return;
  const isCorrect = targetObj.wordEn === currentWord.en;

  if (isCorrect) {
    targetObj.alive = false;
    targetObj.el.style.pointerEvents = 'none';
    targetObj.el.style.opacity = '0.3';
    ss.hits++;
    ss.answered++;
    ss.score += 100;
    bumpDaily();
    playSfx('hit');
    showShooterFX(cx, cy, true, '✓ ' + currentWord.en);
    updateShooterHUD();

    // 全問終了？
    if (ss.answered >= ss.words.length) {
      setTimeout(() => endShooter(), 800);
      return;
    }

    // 次の問題へ
    ss.wordIndex++;
    // 次の正解単語を各的に再割り当て
    assignShooterWords();
    updateShooterQuestion();
  } else {
    ss.misses++;
    ss.noMiss = false;
    ss.lives--;
    playSfx('miss');
    showShooterFX(cx, cy, false, 'MISS!');
    updateShooterHUD();
    const wrap = document.getElementById('sh-wrap');
    if (wrap) { wrap.style.outline = '8px solid #ef4444'; setTimeout(() => { if (wrap) wrap.style.outline = 'none'; }, 300); }
    if (ss.lives <= 0) setTimeout(() => endShooter(), 500);
  }
}

function showShooterFX(x, y, success, label) {
  const layer = document.getElementById('sh-fx');
  if (!layer) return;

  // 爆発リング
  const ring = document.createElement('div');
  ring.style.cssText = `
    position:absolute;left:${x-30}px;top:${y-30}px;
    width:60px;height:60px;border-radius:50%;
    border:4px solid ${success ? '#fbbf24' : '#ef4444'};
    animation:shRing .4s forwards;pointer-events:none;
  `;
  layer.appendChild(ring);
  setTimeout(() => ring.remove(), 400);

  // スコアポップアップ
  const txt = document.createElement('div');
  txt.textContent = label;
  txt.style.cssText = `
    position:absolute;left:${x}px;top:${y - 20}px;
    transform:translateX(-50%);
    font-size:1.4rem;font-weight:900;
    color:${success ? '#fbbf24' : '#ef4444'};
    text-shadow:0 2px 6px rgba(0,0,0,.8);
    animation:shScore .7s forwards;pointer-events:none;
  `;
  layer.appendChild(txt);
  setTimeout(() => txt.remove(), 700);

  // パーティクル（正解時）
  if (success) {
    for (let i = 0; i < 8; i++) {
      const p = document.createElement('div');
      const angle = (i / 8) * Math.PI * 2;
      const dist  = 40 + Math.random() * 30;
      const tx = Math.cos(angle) * dist;
      const ty = Math.sin(angle) * dist;
      p.style.cssText = `
        position:absolute;left:${x}px;top:${y}px;
        width:8px;height:8px;border-radius:50%;
        background:${TARGET_COLORS[i % TARGET_COLORS.length]};
        animation:shParticle .5s forwards;
        --tx:${tx}px;--ty:${ty}px;
        pointer-events:none;
      `;
      layer.appendChild(p);
      setTimeout(() => p.remove(), 500);
    }
  }
}

function updateShooterHUD() {
  const ss = state.shooterState;
  const livesEl = document.getElementById('sh-lives');
  const scoreEl = document.getElementById('sh-score');
  if (livesEl) livesEl.textContent = '❤️'.repeat(ss.lives) + '🖤'.repeat(Math.max(0, SHOOTER_LIVES - ss.lives));
  if (scoreEl) scoreEl.textContent = ss.score.toLocaleString();
}

function startShooterTimer() {
  const ss = state.shooterState;
  const el = document.getElementById('sh-timer');
  if (el) el.textContent = ss.timeLeft;
  const interval = setInterval(() => {
    if (!state.shooterState?.running) { clearInterval(interval); return; }
    state.shooterState.timeLeft--;
    const el = document.getElementById('sh-timer');
    if (el) {
      el.textContent = state.shooterState.timeLeft;
      el.style.color = state.shooterState.timeLeft <= 10 ? '#ef4444' : 'white';
      if (state.shooterState.timeLeft <= 10) el.style.animation = 'shTimerPulse 1s infinite';
    }
    if (state.shooterState.timeLeft <= 0) { clearInterval(interval); endShooter(); }
  }, 1000);
  state.shooterState._interval = interval;
}

window.stopShooter = () => { if (confirm('ゲームを終了しますか？')) endShooter(false); };

function endShooter(completed = true) {
  const ss = state.shooterState;
  if (!ss || ss.rankRound.finished) return;
  ss.running = false;
  clearInterval(ss._interval);
  const bonus = ss.noMiss ? CONFIG.points.shooterBonus * 10 : 0;
  const pts = Math.floor(ss.score / 10) + bonus;
  if (pts > 0) addPoints(state.student.id, pts);
  finishRankedActivity(ss.rankRound, {
    title: 'ゲーム終了！', emoji: '🎯', retryArg: 'shooter', eligible: completed, score: ss.score,
  });
}

// ===== 神経衰弱（全カード表示・タイムアタック） =====
const MEMORY_PAIRS = 8;

// 同じ単語が複数登録されている場合も、内容が同じ英語・日本語なら
// どの組み合わせを選んでもマッチできる共通キーを作る。
function memoryMatchKey(word) {
  const normalize = value => String(value ?? '')
    .normalize('NFKC')
    .trim()
    .replace(/\s+/g, ' ');
  return `${normalize(word.en).toLowerCase()}\u0000${normalize(word.ja)}`;
}

function startMemory(words) {
  startCountdown('神経衰弱', () => beginMemory(words));
}

function beginMemory(words) {
  state.screen = 'memory';
  const pairCount = Math.min(MEMORY_PAIRS, words.length);
  const selected = shuffle(words).slice(0, pairCount);

  const enCards = selected.map((w, i) => ({
    id: `en-${i}`, type: 'en', text: w.en, matchKey: memoryMatchKey(w)
  }));
  const jaCards = selected.map((w, i) => ({
    id: `ja-${i}`, type: 'ja', text: w.ja, matchKey: memoryMatchKey(w)
  }));

  state.memoryState = {
    allCards: shuffle([...enCards, ...jaCards]), // 英語・日本語を混ぜてシャッフル
    enCards,
    jaCards,
    matched: new Set(), // マッチ済みのカードID（組番号ではなく1枚ずつ管理）
    selected: null,
    misses: 0,
    locked: false,
    wrongPair: null,
    startTime: Date.now(),
    timerInterval: null,
    lesson: selectedLessons.join('+'),
    rankRound: rankSession('memory', selectedLessons, pairCount),
  };

  // タイマー開始
  state.memoryState.timerInterval = setInterval(() => {
    const el = document.getElementById('mem-timer');
    if (el) el.textContent = formatMemTime(Date.now() - state.memoryState.startTime);
  }, 100);

  renderMemory();
}

function formatMemTime(ms) {
  const s = Math.floor(ms / 1000);
  const m = Math.floor(s / 60);
  const ss = (s % 60).toString().padStart(2, '0');
  const dec = Math.floor((ms % 1000) / 100);
  return `${m}:${ss}.${dec}`;
}

function renderMemory() {
  const ms = state.memoryState;
  const total   = ms.enCards.length;
  const matched = Math.floor(ms.matched.size / 2);
  const pct     = Math.round((matched / total) * 100);

  const cardStyle = (card) => {
    const isMatched  = ms.matched.has(card.id);
    const isSelected = ms.selected === card.id;
    const isWrong    = ms.wrongPair && ms.wrongPair.includes(card.id);
    if (isMatched)  return `background:#f0fdf4;border-color:#86efac;color:#15803d;opacity:.45;cursor:default;pointer-events:none;`;
    if (isWrong)    return `background:#fef2f2;border-color:#f87171;color:#b91c1c;transform:scale(1.02);box-shadow:0 4px 16px rgba(248,113,113,.4);`;
    if (isSelected) return `background:#dbeafe;border-color:#3b82f6;color:#1d4ed8;transform:scale(1.04);box-shadow:0 4px 18px rgba(59,130,246,.35);`;
    return `background:white;border-color:#e2e8f0;color:var(--text);cursor:pointer;`;
  };

  render(`
    ${header()}
    <div class="container" style="max-width:860px">
      <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:10px;flex-wrap:wrap;gap:8px">
        <h2 style="color:#0891b2">🎴 神経衰弱</h2>
        <div style="display:flex;gap:14px;align-items:center">
          <span style="font-size:1.3rem;font-weight:800;color:#0891b2;font-variant-numeric:tabular-nums" id="mem-timer">0:00.0</span>
          <span style="font-size:.9rem;color:var(--muted)">✅ ${matched}/${total}</span>
          <span style="font-size:.9rem;color:#ef4444">❌ ${ms.misses}</span>
        </div>
      </div>
      <div class="progress-bar" style="margin-bottom:14px">
        <div class="progress-fill" style="width:${pct}%;background:linear-gradient(90deg,#0891b2,#06b6d4)"></div>
      </div>

      <!-- 英語・日本語混合グリッド -->
      <div class="mem-grid">
        ${ms.allCards.map(card => `
          <div data-click="selectMemCard" data-arg="${escapeHtml(card.id)}"
            class="mem-card mem-${card.type}"
            style="${cardStyle(card)}">
            ${escapeHtml(card.text)}
          </div>
        `).join('')}
      </div>

      <div style="text-align:center;margin-top:14px">
        <button class="btn-secondary btn-sm" data-click="quitMemory">やめる</button>
      </div>
    </div>
  `);
}

window.quitMemory = () => {
  if (state.memoryState?.timerInterval) clearInterval(state.memoryState.timerInterval);
  showHome();
};

window.selectMemCard = (cardId) => {
  const ms = state.memoryState;
  if (ms.locked) return; // ミス表示中は操作不可
  const allCards = ms.allCards;
  const card = allCards.find(c => c.id === cardId);
  if (!card || ms.matched.has(card.id)) return;

  if (!ms.selected) {
    // 1枚目を選択
    ms.selected = cardId;
    playSfx('select');
    renderMemory();
    return;
  }

  if (ms.selected === cardId) {
    // 同じカードをタップ→選択解除
    ms.selected = null;
    renderMemory();
    return;
  }

  const first = allCards.find(c => c.id === ms.selected);
  // 同じ種類（英語同士・日本語同士）は選び直し
  if (first.type === card.type) {
    ms.selected = cardId;
    playSfx('select');
    renderMemory();
    return;
  }

  if (first.matchKey === card.matchKey) {
    // マッチ！
    ms.matched.add(first.id);
    ms.matched.add(card.id);
    ms.selected = null;
    bumpDaily();
    playSfx('match');
    renderMemory();
    if (ms.matched.size === ms.allCards.length) {
      // 全ペア完成
      clearInterval(ms.timerInterval);
      const timeMs = Date.now() - ms.startTime;
      setTimeout(() => showMemoryResult(timeMs), 450);
    }
  } else {
    // ミス → 両方を赤く見せてから戻す
    ms.misses++;
    ms.wrongPair = [ms.selected, cardId];
    ms.selected = null;
    ms.locked = true;
    playSfx('wrong');
    renderMemory();
    setTimeout(() => {
      ms.wrongPair = null;
      ms.locked = false;
      renderMemory();
    }, 650);
  }
};

function showMemoryResult(timeMs) {
  const ms = state.memoryState;
  if (!ms || ms.rankRound.finished || state.screen !== 'memory') return;
  const total = ms.enCards.length;
  playSfx('win');
  const pts = CONFIG.points.memoryComplete + Math.max(0, total * CONFIG.points.memoryMatch - ms.misses * 2);
  addPoints(state.student.id, pts);
  savePersonalBest('memory', { timeSec: timeMs / 1000, total, misses: ms.misses });
  finishRankedActivity(ms.rankRound, {
    title: '全部マッチ！', emoji: '🎴', retryArg: 'memory', timeMs,
  });
}

// ===== POP ゲーム =====
const POP_COUNT = 3; // POPカードの枚数

// --- プレイヤー設定画面 ---
function showPOPSetup(words) {
  state.screen = 'pop';
  state.popWords = words;
  render(`
    ${header()}
    <div class="container" style="max-width:520px">
      <div class="card">
        <h2 style="color:#e11d48;margin-bottom:4px">🃏 POP ゲーム</h2>
        <div class="form-group">
          <label for="player-count">プレイヤーの人数</label>
          <select id="player-count">${options([2, 3, 4, 5])}</select>
        </div>
        <div class="note" style="background:#fff1f2;border-color:#e11d48;margin-bottom:16px">
          <p style="color:#9f1239;font-size:.85rem">
            📌 ルール：<br>
            ① カードを1枚引いて単語を読む<br>
            ② 読めたら自分のカードに。読めなかったら「練習カード」へ<br>
            ③ 💥POPカードを引いたら手持ちカードを全部没収！<br>
            ④ 山札がなくなったら終了。一番多くカードを持っている人の勝ち！
          </p>
        </div>
        <div style="display:flex;gap:10px">
          <button class="btn-secondary" style="flex:1" data-click="showLessonSelect" data-arg="pop">← 戻る</button>
          <button class="btn-primary" style="flex:2" data-click="startPOP">ゲームスタート！🃏</button>
        </div>
        <p id="pop-setup-error" style="color:#ef4444;margin-top:10px;font-size:.9rem;min-height:18px"></p>
      </div>
    </div>
  `);
}

window.startPOP = () => {
  const count = Number(document.getElementById('player-count')?.value);
  if (![2, 3, 4, 5].includes(count)) return;
  const players = Array.from({ length: count }, (_, i) => ({ name: 'プレイヤー ' + (i + 1), cards: [], canRead: 0 }));
  // デッキ作成：単語カード＋POPカード
  const wordCards = shuffle(state.popWords).map(w => ({ type: 'word', en: w.en, ja: w.ja }));
  const popCards  = Array.from({ length: POP_COUNT }, () => ({ type: 'pop' }));
  const deck = shuffle([...wordCards, ...popCards]);

  state.popState = {
    deck,
    players,
    currentPlayer: 0,
    practiceCards: [],   // 読めなかったカード
    drawnCard: null,
    phase: 'draw',       // draw | reveal | result
  };
  startCountdown('POPゲーム', () => {
    state.screen = 'pop';
    state.popState.rankRound = rankSession('pop', selectedLessons, wordCards.length, count);
    renderPOP();
  });
};

// --- 読み上げ判定の制限時間（秒） ---
const POP_TIME_LIMIT = 8;

function clearPOPTimer() {
  const ps = state.popState;
  if (ps?._timer) { clearInterval(ps._timer); ps._timer = null; }
}

function startPOPTimer() {
  const ps = state.popState;
  clearPOPTimer();
  ps.timeLeft = POP_TIME_LIMIT;
  ps._timer = setInterval(() => {
    if (!state.popState || state.popState !== ps) { clearInterval(ps._timer); return; }
    ps.timeLeft--;
    const el = document.getElementById('pop-timer');
    if (el) {
      el.textContent = ps.timeLeft;
      el.style.color = ps.timeLeft <= 3 ? '#ef4444' : '#be185d';
      if (ps.timeLeft <= 3) playSfx('select'); // カウントダウン音
    }
    if (ps.timeLeft <= 0) {
      clearPOPTimer();
      // 時間切れ → 正解の発音を自動再生し「読めなかった」扱いで次の人へ
      const card = ps.drawnCard;
      toast('⏰ 時間切れ！正解の発音を聞こう', 2000);
      if (card?.en) speakWord(card.en);
      playSfx('wrong');
      // ボタンを無効化（二重操作防止）
      document.querySelectorAll('.btn-success, .btn-danger').forEach(b => b.disabled = true);
      setTimeout(() => {
        // まだ同じカードの判定待ちのときだけ実行
        if (state.popState === ps && ps.phase === 'reveal' && ps.drawnCard === card) {
          cardResult(false);
        }
      }, 1800); // 発音を聞く時間を確保
    }
  }, 1000);
}

// --- メインゲーム画面 ---
function renderPOP() {
  const ps = state.popState;
  const player = ps.players[ps.currentPlayer];
  const remaining = ps.deck.length;
  const totalCards = ps.players.reduce((s, p) => s + p.cards.length, 0);
  clearPOPTimer();

  render(`
    ${header()}
    <div class="container" style="max-width:560px">
      <!-- スコアボード -->
      <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:16px">
        ${ps.players.map((p, i) => `
          <div style="background:${i === ps.currentPlayer ? '#fef3c7' : 'white'};border:2px solid ${i === ps.currentPlayer ? '#f59e0b' : '#e2e8f0'};
            border-radius:10px;padding:8px 14px;flex:1;min-width:80px;text-align:center">
            <div style="font-size:.8rem;color:var(--muted)">${p.name}</div>
            <div style="font-weight:800;font-size:1.1rem;color:${i === ps.currentPlayer ? '#d97706' : 'var(--text)'}">🃏 ${p.cards.length}枚</div>
          </div>
        `).join('')}
      </div>

      <!-- 山札情報 -->
      <div style="text-align:center;margin-bottom:12px;color:var(--muted);font-size:.9rem">
        山札残り <strong>${remaining}</strong> 枚
        ${ps.practiceCards.length > 0 ? ` ／ 練習カード ${ps.practiceCards.length}枚` : ''}
      </div>

      <!-- カードエリア -->
      <div style="background:linear-gradient(135deg,#fdf2f8,#fce7f3);border-radius:20px;padding:32px 20px;text-align:center;margin-bottom:20px;min-height:180px;display:flex;align-items:center;justify-content:center;flex-direction:column">
        ${ps.phase === 'draw' ? `
          <p style="font-size:1.1rem;font-weight:700;margin-bottom:16px;color:#be185d">
            ${player.name} さんの番！
          </p>
          <div style="font-size:5rem;margin-bottom:8px">🂠</div>
          <button class="btn-primary" style="background:linear-gradient(135deg,#e11d48,#be123c);font-size:1.1rem;padding:14px 32px" data-click="drawCard">
            カードを引く！
          </button>
        ` : ps.drawnCard.type === 'pop' ? `
          <div style="font-size:4rem;animation:popIn .4s cubic-bezier(.34,1.56,.64,1)">💥</div>
          <div style="font-size:2rem;font-weight:900;color:#e11d48;margin:8px 0">POP！！</div>
          <p style="color:#be185d;font-weight:600;margin-bottom:16px">${player.name} さんの手持ちカードが没収！</p>
          <button class="btn-primary" style="background:linear-gradient(135deg,#e11d48,#be123c)" data-click="resolvePOP">OK</button>
        ` : `
          <p style="color:var(--muted);margin-bottom:8px;font-size:.9rem">${player.name} さんが引いたカード</p>
          <div style="display:flex;align-items:center;justify-content:center;gap:6px;margin-bottom:8px">
            <span style="font-size:1.1rem">⏰</span>
            <span id="pop-timer" style="font-size:1.8rem;font-weight:900;color:#be185d;font-variant-numeric:tabular-nums">${POP_TIME_LIMIT}</span>
            <span style="font-size:.85rem;color:var(--muted)">秒以内にジャッジ！</span>
          </div>
          <div style="font-size:2.6rem;font-weight:900;letter-spacing:2px;color:#1e293b;margin-bottom:20px">${escapeHtml(ps.drawnCard.en)}</div>
          <p style="color:#be185d;font-size:.9rem;margin-bottom:16px">読めるか確認してから発音を聞いてみよう！</p>
          <button data-click="speakWord" data-arg="${escapeHtml(ps.drawnCard.en)}"
            style="background:linear-gradient(135deg,#6366f1,#4f46e5);color:white;border:none;border-radius:12px;
            padding:12px 28px;font-size:1rem;font-weight:700;cursor:pointer;margin-bottom:20px;display:block;margin-left:auto;margin-right:auto">
            🔊 正解の発音
          </button>
          <div style="display:flex;gap:12px;justify-content:center">
            <button class="btn-success" style="font-size:1rem;padding:12px 24px" data-click="cardResult" data-arg="true">✅ 読めた！</button>
            <button class="btn-danger"  style="font-size:1rem;padding:12px 24px" data-click="cardResult" data-arg="false">❌ 読めなかった</button>
          </div>
        `}
      </div>

      <button class="btn-secondary btn-sm" data-click="endPOP">ゲームを終わらせる</button>
    </div>
  `);
  // 単語カードが出ている間だけタイマー起動
  if (ps.phase === 'reveal' && ps.drawnCard?.type === 'word') startPOPTimer();
}

window.speakWord = (word) => {
  if (window._sfxMuted) return;
  if (!window.speechSynthesis) { toast('このブラウザは音声未対応です'); return; }
  window.speechSynthesis.cancel();
  const utter = new SpeechSynthesisUtterance(word);
  utter.lang = 'en-US';
  utter.rate = 0.85;
  window.speechSynthesis.speak(utter);
};

window.drawCard = () => {
  const ps = state.popState;
  if (ps.deck.length === 0) { showPOPResult(); return; }
  ps.drawnCard = ps.deck.pop();
  ps.phase = 'reveal';
  playSfx(ps.drawnCard.type === 'pop' ? 'pop' : 'select');
  renderPOP();
};

window.cardResult = (canRead) => {
  const ps = state.popState;
  if (!ps || ps.phase !== 'reveal' || !ps.drawnCard) return; // 二重実行防止
  clearPOPTimer();
  const player = ps.players[ps.currentPlayer];
  if (canRead) {
    player.cards.push(ps.drawnCard);
    player.canRead++;
  } else {
    ps.practiceCards.push(ps.drawnCard);
  }
  ps.drawnCard = null;
  ps.phase = 'draw';
  // 次のプレイヤーへ
  ps.currentPlayer = (ps.currentPlayer + 1) % ps.players.length;
  if (ps.deck.length === 0) { showPOPResult(); return; }
  renderPOP();
};

window.resolvePOP = () => {
  const ps = state.popState;
  const player = ps.players[ps.currentPlayer];
  // 手持ちカードを山札に戻してシャッフル
  ps.deck = shuffle([...ps.deck, ...player.cards]);
  player.cards = [];
  ps.drawnCard = null;
  ps.phase = 'draw';
  ps.currentPlayer = (ps.currentPlayer + 1) % ps.players.length;
  if (ps.deck.length === 0) { showPOPResult(); return; }
  renderPOP();
};

// --- 結果画面 ---
function showPOPResult(completed = true) {
  const ps = state.popState;
  if (!ps?.rankRound || ps.rankRound.finished) return;
  clearPOPTimer();
  playSfx('win');
  ps.phase = 'result';
  finishRankedActivity(ps.rankRound, {
    title: 'ゲーム終了！', emoji: '🃏', retryAction: 'restartPOP',
    eligible: completed, score: Math.max(...ps.players.map(p => p.cards.length)),
  });
}

// ===== 文型パズル（語順マスター） =====
const PATTERN_QUESTIONS = [
  { pattern: "S + V + O",       hint: "「私は野球をします。」", cards: [{text:"I",role:"S"},{text:"play",role:"V"},{text:"baseball.",role:"O"}], order: ["S","V","O"] },
  { pattern: "S + V + C",       hint: "「そのリンゴは甘い。」", cards: [{text:"The apple",role:"S"},{text:"is",role:"V"},{text:"sweet.",role:"C"}], order: ["S","V","C"] },
  { pattern: "S + V + O + O",   hint: "「彼は私にプレゼントをくれた。」", cards: [{text:"He",role:"S"},{text:"gave",role:"V"},{text:"me",role:"O"},{text:"a present.",role:"O"}], order: ["S","V","O","O"] },
  { pattern: "S + V + O + C",   hint: "「そのニュースは彼女を幸せにした。」", cards: [{text:"The news",role:"S"},{text:"made",role:"V"},{text:"her",role:"O"},{text:"happy.",role:"C"}], order: ["S","V","O","C"] },
  { pattern: "V + O",           hint: "【命令文】「窓を開けなさい。」", cards: [{text:"Open",role:"V"},{text:"the window.",role:"O"}], order: ["V","O"] },
  { pattern: "S + AUX + V + O", hint: "【否定文】「私はテニスをしません。」", cards: [{text:"I",role:"S"},{text:"do not",role:"AUX"},{text:"play",role:"V"},{text:"tennis.",role:"O"}], order: ["S","AUX","V","O"] },
  { pattern: "S + AUX + V + O", hint: "【現在進行形】「彼は今、昼食を食べているところです。」", cards: [{text:"He",role:"S"},{text:"is",role:"AUX"},{text:"eating",role:"V"},{text:"lunch now.",role:"O"}], order: ["S","AUX","V","O"] },
  { pattern: "S + AUX + V + O", hint: "【現在完了形】「私はちょうど宿題を終えたところです。」", cards: [{text:"I",role:"S"},{text:"have",role:"AUX"},{text:"finished",role:"V"},{text:"my homework.",role:"O"}], order: ["S","AUX","V","O"] },
  { pattern: "S + AUX + V + O", hint: "【助動詞の文】「あなたは英語を話すことができる。」", cards: [{text:"You",role:"S"},{text:"can",role:"AUX"},{text:"speak",role:"V"},{text:"English.",role:"O"}], order: ["S","AUX","V","O"] },
  { pattern: "S + V + O + C",   hint: "【最後の挑戦】「私たちは彼をトムと呼びます。」", cards: [{text:"We",role:"S"},{text:"call",role:"V"},{text:"him",role:"O"},{text:"Tom.",role:"C"}], order: ["S","V","O","C"] },
];

const PAT_COLOR  = { S:'#ef4444', V:'#22c55e', O:'#3b82f6', C:'#a855f7', AUX:'#eab308', M:'#14b8a6' };
const PAT_BORDER = { S:'#b91c1c', V:'#15803d', O:'#1d4ed8', C:'#7e22ce', AUX:'#a16207', M:'#0f766e' };
const PAT_LABEL  = { S:'主語', V:'動詞', O:'目的語', C:'補語', AUX:'助動詞/否定', M:'修飾語' };
const PAT_ROLES  = Object.keys(PAT_LABEL); // ['S','V','O','C','AUX','M']

// ===== 第1〜第5文型の英文プール（毎回ここからランダム出題） =====
const S = t => ({ text: t, role: 'S' });
const V = t => ({ text: t, role: 'V' });
const O = t => ({ text: t, role: 'O' });
const C = t => ({ text: t, role: 'C' });

const PATTERN_BANK = {
  // 第1文型 S + V（〜が…する）
  '1': [
    { hint: '鳥は飛ぶ。',           cards: [S('Birds'), V('fly.')] },
    { hint: '赤ちゃんが泣いた。',    cards: [S('The baby'), V('cried.')] },
    { hint: '太陽は昇る。',         cards: [S('The sun'), V('rises.')] },
    { hint: '犬は走る。',           cards: [S('Dogs'), V('run.')] },
    { hint: '彼女はほほ笑んだ。',    cards: [S('She'), V('smiled.')] },
    { hint: 'その犬は眠っている。',  cards: [S('The dog'), V('sleeps.')] },
    { hint: '私たちは歩いた。',      cards: [S('We'), V('walked.')] },
    { hint: '彼らは泳いだ。',        cards: [S('They'), V('swam.')] },
    { hint: '電車が止まった。',      cards: [S('The train'), V('stopped.')] },
    { hint: '父は働いている。',      cards: [S('My father'), V('works.')] },
    { hint: '星が輝く。',           cards: [S('The stars'), V('shine.')] },
    { hint: 'みんなが笑った。',      cards: [S('Everyone'), V('laughed.')] },
  ],
  // 第2文型 S + V + C（〜は…だ／になる）
  '2': [
    { hint: '彼女は先生だ。',        cards: [S('She'), V('is'), C('a teacher.')] },
    { hint: '彼は幸せそうに見える。', cards: [S('He'), V('looks'), C('happy.')] },
    { hint: 'このリンゴは甘い。',    cards: [S('This apple'), V('is'), C('sweet.')] },
    { hint: '彼らは生徒だ。',        cards: [S('They'), V('are'), C('students.')] },
    { hint: 'スープが冷めた。',      cards: [S('The soup'), V('got'), C('cold.')] },
    { hint: '父は医者だ。',          cards: [S('My father'), V('is'), C('a doctor.')] },
    { hint: '彼女は有名になった。',   cards: [S('She'), V('became'), C('famous.')] },
    { hint: 'あなたは疲れて見える。', cards: [S('You'), V('look'), C('tired.')] },
    { hint: 'その話は面白そうだ。',   cards: [S('The story'), V('sounds'), C('interesting.')] },
    { hint: '今日は寒い。',          cards: [S('It'), V('is'), C('cold.')] },
  ],
  // 第3文型 S + V + O（〜は…を〜する）
  '3': [
    { hint: '私はテニスをする。',     cards: [S('I'), V('play'), O('tennis.')] },
    { hint: '彼女は本を読む。',       cards: [S('She'), V('reads'), O('books.')] },
    { hint: '私たちは英語を勉強する。', cards: [S('We'), V('study'), O('English.')] },
    { hint: '彼は音楽が好きだ。',     cards: [S('He'), V('likes'), O('music.')] },
    { hint: '彼らは映画を見た。',     cards: [S('They'), V('watched'), O('a movie.')] },
    { hint: '私は昼食を食べた。',     cards: [S('I'), V('ate'), O('lunch.')] },
    { hint: 'トムはサッカーをする。', cards: [S('Tom'), V('plays'), O('soccer.')] },
    { hint: '彼女は猫を飼っている。',  cards: [S('She'), V('has'), O('a cat.')] },
    { hint: '私たちは京都を訪れた。',  cards: [S('We'), V('visited'), O('Kyoto.')] },
    { hint: '彼はドアを開けた。',     cards: [S('He'), V('opened'), O('the door.')] },
  ],
  // 第4文型 S + V + O + O（〜は(人)に(物)を…する）
  '4': [
    { hint: '彼は私にプレゼントをくれた。', cards: [S('He'), V('gave'), O('me'), O('a present.')] },
    { hint: '彼女は彼に手紙を送った。',    cards: [S('She'), V('sent'), O('him'), O('a letter.')] },
    { hint: '私は彼女にアルバムを見せた。', cards: [S('I'), V('showed'), O('her'), O('my album.')] },
    { hint: '母は私に昼食を作ってくれた。', cards: [S('My mother'), V('made'), O('me'), O('lunch.')] },
    { hint: '彼は私たちに話をしてくれた。', cards: [S('He'), V('told'), O('us'), O('a story.')] },
    { hint: '先生は私たちに英語を教えた。', cards: [S('The teacher'), V('taught'), O('us'), O('English.')] },
    { hint: '彼女は彼に時計を買った。',    cards: [S('She'), V('bought'), O('him'), O('a watch.')] },
    { hint: '私は犬に食べ物をあげた。',    cards: [S('I'), V('gave'), O('the dog'), O('some food.')] },
    { hint: '彼は私にメールを送った。',    cards: [S('He'), V('sent'), O('me'), O('an email.')] },
    { hint: '彼らは私たちに道を教えた。',  cards: [S('They'), V('showed'), O('us'), O('the way.')] },
  ],
  // 第5文型 S + V + O + C（〜は(人・物)を…にする／と呼ぶ）
  '5': [
    { hint: '私たちは彼をトムと呼ぶ。',     cards: [S('We'), V('call'), O('him'), C('Tom.')] },
    { hint: 'その知らせは彼女を幸せにした。', cards: [S('The news'), V('made'), O('her'), C('happy.')] },
    { hint: '彼らは赤ちゃんをエマと名付けた。', cards: [S('They'), V('named'), O('the baby'), C('Emma.')] },
    { hint: '彼女は部屋をきれいに保つ。',    cards: [S('She'), V('keeps'), O('the room'), C('clean.')] },
    { hint: '私はその本が簡単だと分かった。', cards: [S('I'), V('found'), O('the book'), C('easy.')] },
    { hint: '私たちは壁を白く塗った。',      cards: [S('We'), V('painted'), O('the wall'), C('white.')] },
    { hint: 'その映画は私を悲しくさせた。',  cards: [S('The movie'), V('made'), O('me'), C('sad.')] },
    { hint: '私たちはその犬をポチと呼ぶ。',  cards: [S('We'), V('call'), O('the dog'), C('Pochi.')] },
    { hint: '彼の言葉は私たちを怒らせた。',  cards: [S('His words'), V('made'), O('us'), C('angry.')] },
    { hint: '彼女はドアを開けたままにした。', cards: [S('She'), V('left'), O('the door'), C('open.')] },
  ],
};

const PATTERN_MODE_LABEL = {
  '1': '第1文型（S+V）',
  '2': '第2文型（S+V+C）',
  '3': '第3文型（S+V+O）',
  '4': '第4文型（S+V+O+O）',
  '5': '第5文型（S+V+O+C）',
  'mix': 'ごちゃまぜ',
  'textbook': '教科書本文',
};

function buildPatternItem(raw) {
  const order = raw.cards.map(c => c.role);
  return { hint: raw.hint, cards: raw.cards, order, pattern: order.join(' + ') };
}

// --- 選択メニュー ---
const PATTERN_NICKNAME = {
  '1': { name: 'スティッチ構文', ex: '「スティッチ、寝る」' },
  '2': { name: '「僕はクマ〜♪」構文', ex: '「僕は＝クマ」' },
  '3': { name: 'マッシュル構文', ex: '「俺の握力は全てを破壊する」' },
  '4': { name: 'サンタさん構文', ex: '「サンタは子どもにプレゼントをあげる」' },
  '5': { name: 'あだ名構文', ex: '「みんなは俺をキングと呼ぶ」' },
};

function startPattern() {
  state.screen = 'pattern';
  const btn = (mode, sub, color) => {
    const nick = PATTERN_NICKNAME[mode];
    return `
    <button class="menu-card" style="text-align:center;cursor:pointer;border:none;width:100%"
      data-click="patternMode" data-arg="${escapeHtml(mode)}">
      <div class="icon" style="font-size:1.6rem">${color}</div>
      ${nick ? `
        <div style="font-weight:800;font-size:1.02rem;color:var(--primary);margin:4px 0 2px">${nick.name}</div>
        <div style="font-size:.78rem;color:var(--accent);margin-bottom:6px">${nick.ex}</div>
        <h3 style="margin:2px 0;font-size:.95rem">${PATTERN_MODE_LABEL[mode]}</h3>
      ` : `<h3 style="margin:4px 0">${PATTERN_MODE_LABEL[mode]}</h3>`}
      <p>${sub}</p>
    </button>`;
  };
  render(`
    ${header()}
    <div class="container" style="max-width:720px">
      <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:14px">
        <h2 style="color:var(--primary)">🧩 文型パズル</h2>
        <button class="btn-secondary btn-sm" data-click="showHome">← 戻る</button>
      </div>
      <p style="color:var(--muted);margin-bottom:16px">学びたい「型」を選んでね。第1〜第5・ごちゃまぜは毎回ランダムに出題されます。</p>
      <div class="menu-grid">
        ${btn('1', '主語＋動詞', '①')}
        ${btn('2', '主語＋動詞＋補語', '②')}
        ${btn('3', '主語＋動詞＋目的語', '③')}
        ${btn('4', '主語＋動詞＋目的語＋目的語', '④')}
        ${btn('5', '主語＋動詞＋目的語＋補語', '⑤')}
        ${btn('mix', '第1〜第5をまぜて出題', '🎲')}
        ${btn('textbook', '先生が登録した文で練習', '📖')}
      </div>
    </div>
  `);
}

window.patternMode = async (mode) => {
  let list = [];

  if (mode === 'textbook') {
    showPatternLessonSelect();
    return;
  } else if (mode === 'mix') {
    const all = [].concat(...Object.keys(PATTERN_BANK).map(k => PATTERN_BANK[k]));
    list = shuffle(all).slice(0, 12).map(buildPatternItem);
  } else {
    const pool = PATTERN_BANK[mode] || [];
    list = shuffle([...pool]).slice(0, 10).map(buildPatternItem);
  }

  beginPatternSession(list, mode);
};

// タイム計測付きでセッション開始
function beginPatternSession(list, mode) {
  startCountdown('文型パズル', () => startPatternSession(list, mode));
}

function startPatternSession(list, mode) {
  state.screen = 'pattern';
  const st = {
    list: shuffle(list), index: 0, correct: 0, solved: false, mode,
    startTime: Date.now(),
    rankRound: rankSession('pattern', mode === 'textbook' ? patternLessons : [], list.length),
  };
  state.patternState = st;
  st._timer = setInterval(() => {
    if (state.screen !== 'pattern' || state.patternState !== st) { clearInterval(st._timer); return; }
    const el = document.getElementById('pat-timer');
    if (el) el.textContent = formatMemTime(Date.now() - st.startTime);
  }, 200);
  renderPattern();
}

// --- 教科書本文：レッスン選択（複数選択OK） ---
let patternLessons = [];

function showPatternLessonSelect() {
  patternLessons = [];
  render(`
    ${header()}
    <div class="container" style="max-width:560px">
      <div class="card">
        <h2 style="color:var(--primary);margin-bottom:4px">📖 教科書本文</h2>
        <p style="color:var(--muted);margin-bottom:4px">${state.student.grade} ${state.student.class} のレッスンを選んでね</p>
        <p style="color:var(--accent);font-size:.85rem;margin-bottom:16px">複数選択OK！タップで選択／解除</p>
        <div class="form-group">
          <label>レッスン</label>
          <div class="select-grid">
            ${CONFIG.lessons.map(l => `<button class="select-btn" data-click="togglePatternLesson" data-arg="${escapeHtml(l)}">${l}</button>`).join('')}
          </div>
        </div>
        <div id="pat-lesson-count" style="text-align:center;color:var(--muted);font-size:.85rem;margin-bottom:12px"></div>
        <div style="display:flex;gap:10px">
          <button class="btn-secondary" style="flex:1" data-click="startPattern">← 戻る</button>
          <button class="btn-primary" style="flex:2" data-click="startPatternTextbook">スタート！</button>
        </div>
        <p id="pat-lesson-error" style="color:#ef4444;margin-top:10px;font-size:.9rem;min-height:18px"></p>
      </div>
    </div>
  `);
}

window.togglePatternLesson = (l, btn) => {
  const idx = patternLessons.indexOf(l);
  if (idx === -1) { patternLessons.push(l); btn.classList.add('active'); }
  else            { patternLessons.splice(idx, 1); btn.classList.remove('active'); }
  const el = document.getElementById('pat-lesson-count');
  if (el) el.textContent = patternLessons.length > 0 ? `${patternLessons.length}レッスン選択中` : '';
};

window.startPatternTextbook = async () => {
  const errEl = document.getElementById('pat-lesson-error');
  if (patternLessons.length === 0) {
    if (errEl) errEl.textContent = 'レッスンを選んでください';
    return;
  }
  if (errEl) errEl.textContent = '読み込み中…';

  // 選んだレッスンの文を並列取得
  const results = await Promise.all(
    patternLessons.map(l =>
      getPatternsByLesson(state.student.grade, state.student.class, l).catch(() => [])
    )
  );
  const pats = [].concat(...results);
  const list = pats.map(p => ({ hint: p.ja, cards: p.chunks, order: p.chunks.map(c => c.role), pattern: p.pattern }));

  if (list.length === 0) {
    if (errEl) errEl.textContent = 'このレッスンには文が登録されていません。先生に登録してもらおう！';
    return;
  }

  beginPatternSession(list, 'textbook');
};

function renderPattern() {
  const st = state.patternState;
  if (st.index >= st.list.length) { showPatternResult(); return; }
  st.solved = false;
  const q = st.list[st.index];
  // 元の語順と同じにならないまでシャッフル（最大10回試行）
  let shuffled = shuffle(q.cards);
  if (q.cards.length > 1) {
    let tries = 0;
    while (tries < 10 && shuffled.every((c, i) => c === q.cards[i])) {
      shuffled = shuffle(q.cards);
      tries++;
    }
  }

  const cardHTML = (c) => {
    const dark = c.role === 'AUX';
    return `<div class="pat-card" data-role="${c.role}" data-click="patternMove"
      style="background:${PAT_COLOR[c.role]};color:${dark ? '#1e293b' : 'white'};border-bottom:4px solid ${PAT_BORDER[c.role]}">${escapeHtml(c.text)}</div>`;
  };
  const legend = Object.keys(PAT_LABEL).map(r =>
    `<span style="display:inline-flex;align-items:center;gap:4px">
      <span style="width:12px;height:12px;border-radius:3px;background:${PAT_COLOR[r]};display:inline-block"></span>${PAT_LABEL[r]}</span>`).join('');

  render(`
    <style>
      .pat-mission { background:#eff6ff; border-left:6px solid var(--primary); border-radius:12px; padding:16px 18px; margin:14px 0 10px; text-align:center; }
      .pat-badge { display:inline-block; background:var(--primary); color:white; padding:4px 16px; border-radius:8px; font-weight:800; font-size:1rem; margin-bottom:8px; }
      .pat-hint { font-size:1.35rem; font-weight:800; color:#1e293b; line-height:1.4; }
      .pat-legend { font-size:.8rem; color:var(--muted); margin-bottom:12px; display:flex; gap:12px; flex-wrap:wrap; justify-content:center; }
      .pat-section { text-align:left; font-weight:700; color:var(--muted); margin:6px 2px; font-size:.88rem; }
      .pat-pool, .pat-zone { display:flex; flex-wrap:wrap; gap:12px; justify-content:center; padding:16px; border-radius:12px; min-height:74px; }
      .pat-pool { background:#fafafa; border:2px dashed #cbd5e1; margin-bottom:14px; }
      .pat-zone { background:#eef2f7; border:2px solid #cbd5e1; margin-bottom:12px; }
      .pat-card { padding:12px 20px; font-size:1.25rem; font-weight:800; border-radius:10px; cursor:pointer; user-select:none; box-shadow:0 4px 10px rgba(0,0,0,.15); transition:transform .12s; }
      .pat-card:hover { transform:translateY(-3px); }
      @keyframes patShake {
        0%,100% { transform: translateX(0); }
        25% { transform: translateX(-6px); }
        50% { transform: translateX(6px); }
        75% { transform: translateX(-4px); }
      }
      .pat-result { font-size:1.35rem; font-weight:800; min-height:40px; text-align:center; margin:6px 0 14px; }
    </style>
    ${header()}
    <div class="container" style="max-width:820px">
      <div class="typing-progress">
        <span>${st.index + 1} / ${st.list.length}</span>
        <span id="pat-timer" style="font-weight:800;color:var(--primary);font-variant-numeric:tabular-nums">${formatMemTime(Date.now() - st.startTime)}</span>
        <span>✅ ${st.correct}</span>
      </div>
      <div class="pat-mission">
        <div class="pat-badge">目標の型：${escapeHtml(q.pattern)}</div>
        <div class="pat-hint">${escapeHtml(q.hint)}</div>
      </div>
      <div class="pat-legend">${legend}</div>
      <div class="pat-section">▼ 単語（タップで下へ移動）</div>
      <div id="pat-pool" class="pat-pool">${shuffled.map(cardHTML).join('')}</div>
      <div class="pat-section">▼ 組み立てた英文（タップで戻す）</div>
      <div id="pat-zone" class="pat-zone"></div>
      <div id="pat-result" class="pat-result"></div>
      <div style="display:flex;gap:10px;justify-content:center">
        <button class="btn-secondary btn-sm" data-click="renderPattern">やり直す</button>
        <button class="btn-secondary btn-sm" data-click="showHome">やめる</button>
      </div>
    </div>
  `);
}

window.patternMove = (card) => {
  const pool = document.getElementById('pat-pool');
  const zone = document.getElementById('pat-zone');
  if (!pool || !zone) return;
  const st = state.patternState;
  const q  = st.list[st.index];

  if (card.parentNode === pool) {
    // 次に置くべきカードと違うものは置けない（ぶぶー音＋ゆれる＋タイムペナルティ）
    // 役割だけでなく単語そのものも判定（SVOOでO同士を入れ替えるのを防ぐ）
    const expected = q.cards[zone.children.length];
    if (!expected || card.dataset.role !== expected.role || card.textContent.trim() !== expected.text) {
      playSfx('wrong');
      st.penaltyTaps = (st.penaltyTaps || 0) + 1; // 連打対策：1回ごとに+5秒
      card.style.animation = 'none';
      card.offsetHeight; // アニメーションをリセット
      card.style.animation = 'patShake .3s';
      const result = document.getElementById('pat-result');
      if (result) {
        result.textContent = `❌ その順番じゃないよ！ ⏱ +5秒（合計 +${st.penaltyTaps * 5}秒）`;
        result.style.color = 'var(--danger)';
      }
      return;
    }
    playSfx('select');
    zone.appendChild(card);
    const result = document.getElementById('pat-result');
    if (result) result.textContent = '';
  } else {
    pool.appendChild(card);
    document.getElementById('pat-result').textContent = '';
  }
  patternCheck();
};

function patternCheck() {
  const st = state.patternState;
  const q  = st.list[st.index];
  const zone   = document.getElementById('pat-zone');
  const result = document.getElementById('pat-result');
  const cards = [...zone.children];
  if (cards.length !== q.order.length) { result.textContent = ''; return; }

  const ok = cards.every((c, i) =>
    c.dataset.role === q.order[i] && c.textContent.trim() === q.cards[i].text);
  if (ok) {
    result.textContent = '⭕ 正解！ Excellent!! ✨';
    result.style.color = 'var(--success)';
    if (!st.solved) {
      st.solved = true;
      st.correct++;
      playSfx('correct');
      addPoints(state.student.id, CONFIG.points.patternCorrect);
      // 正解したら自動で次の問題へ
      zone.querySelectorAll('.pat-card').forEach(c => c.style.pointerEvents = 'none');
      setTimeout(() => patternNext(), 800);
    }
  } else {
    result.textContent = '❌ 「型」がちがうよ。もう一度！';
    result.style.color = 'var(--danger)';
    playSfx('wrong');
  }
}

window.patternNext = () => {
  state.patternState.index++;
  renderPattern();
};

function showPatternResult() {
  const st = state.patternState;
  if (st.rankRound.finished) return;
  clearInterval(st._timer);
  const timeMs = Date.now() - st.startTime + (st.penaltyTaps || 0) * 5000;
  if (st.correct === st.list.length) addPoints(state.student.id, CONFIG.points.patternPerfect);
  savePersonalBest('pattern', { timeSec: timeMs / 1000, total: st.list.length, correct: st.correct });
  playSfx('win');
  finishRankedActivity(st.rankRound, {
    title: '全問クリア！', emoji: '🧩',
    retryAction: 'patternMode',
    retryArg: st.mode, timeMs,
  });
}

// --- ランクアップ演出 ---
function showRankUp(rank) {
  const el = document.createElement('div');
  el.className = 'rankup-popup';
  el.innerHTML = `
    <div class="overlay" data-click="dismissPopup"></div>
    <div class="rankup-inner">
      <div class="big-emoji">${rank.emoji}</div>
      <h2>ランクアップ！</h2>
      <p style="font-size:1.2rem;font-weight:700;margin:8px 0">${rank.name} になったよ！</p>
      <p style="color:var(--muted);margin-bottom:20px">おめでとう🎉</p>
      <button class="btn-primary" data-click="dismissPopup">やったー！</button>
    </div>
  `;
  document.body.appendChild(el);
}

// --- 先生からの連絡 ---
const NOTICE_LIMIT = 30;
const noticeFetches = new WeakMap();
const noticeDate = new Intl.DateTimeFormat('ja-JP', {
  timeZone: 'Asia/Tokyo', dateStyle: 'medium', timeStyle: 'short',
});

function noticeBoardKey(grade, cls) {
  const g = CONFIG.grades.indexOf(grade) + 1;
  const c = CONFIG.classes.indexOf(cls) + 1;
  return g && c ? `g${g}-c${c}` : null;
}

function noticeCollection(key, archive = false) {
  return F.collection(db, 'announcementBoards', key, archive ? 'posts' : 'publicPosts');
}

async function showNoticeList(grade, cls, target, archive = false) {
  const key = noticeBoardKey(grade, cls);
  if (!key || !target) return;
  const generation = Symbol();
  noticeFetches.set(target, generation);
  const current = () => target.isConnected && noticeFetches.get(target) === generation;
  target.textContent = '連絡を読み込み中…';
  try {
    const q = F.query(noticeCollection(key, archive), F.orderBy('postedAt', 'desc'), F.limit(NOTICE_LIMIT));
    const result = await F.getDocsFromServer(q);
    if (!current()) return;
    if (result.empty) {
      target.textContent = '連絡はまだありません。';
      return;
    }
    target.innerHTML = result.docs.map(d => {
      const { title, body, postedAt } = d.data();
      const stamp = postedAt?.toDate?.();
      const date = stamp && Number.isFinite(stamp.getTime()) ? noticeDate.format(stamp) : '';
      return `<article class="card" style="margin:0 0 12px;padding:18px;overflow-wrap:anywhere">
        <h3>${escapeHtml(title)}</h3>
        <p style="color:var(--muted);font-size:.8rem;margin:4px 0 12px">${escapeHtml(date)}</p>
        <p style="white-space:pre-wrap;line-height:1.65">${escapeHtml(body)}</p>
      </article>`;
    }).join('');
  } catch {
    if (current()) target.textContent = '連絡を読み込めませんでした。「更新」を押して再度お試しください。';
  }
}

function showStudentBoard() {
  if (state.role !== 'student' || !state.student) return;
  const { grade, class: cls } = state.student;
  state.screen = 'announcements';
  render(`
    ${header()}
    <div class="container" style="max-width:720px">
      <div class="card" style="margin-bottom:16px">
        <h2>📋 掲示板</h2>
        <p style="margin:8px 0 12px;color:var(--muted)">${escapeHtml(grade)}${escapeHtml(cls)}への連絡</p>
        <button type="button" class="btn-secondary" data-click="showHome">← ホームへ</button>
        <button type="button" class="btn-secondary" data-click="showStudentBoard">更新</button>
      </div>
      <div id="notice-list" aria-live="polite"></div>
    </div>
  `);
  return showNoticeList(grade, cls, document.getElementById('notice-list'));
}

function renderTeacherBoard() {
  return `
    <div class="card" style="margin-bottom:16px">
      <h2>📋 先生からの連絡</h2>
      <p style="margin:8px 0 16px;color:var(--muted)">URLを知る人は誰でも学年・組を選んで読めます。氏名・成績・パスワードなど、公開できない情報は書かないでください。</p>
      <form id="notice-form">
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px">
          <div class="form-group"><label for="notice-grade">学年</label>
            <select id="notice-grade" required><option value="">学年を選ぶ</option>${options(CONFIG.grades)}</select></div>
          <div class="form-group"><label for="notice-class">組</label>
            <select id="notice-class" required><option value="">組を選ぶ</option>${options(CONFIG.classes)}</select></div>
        </div>
        <div class="form-group"><label for="notice-title">件名</label>
          <input id="notice-title" type="text" required maxlength="80"></div>
        <div class="form-group"><label for="notice-body">本文</label>
          <textarea id="notice-body" required maxlength="2000" rows="6" style="width:100%;padding:10px;border:1px solid #cbd5e1;border-radius:8px;font:inherit"></textarea></div>
        <button type="submit" class="btn-primary">掲示板に投稿</button>
        <p id="notice-status" role="status" style="margin-top:10px"></p>
      </form>
    </div>
    <section aria-label="投稿済みの連絡">
      <h3 style="margin-bottom:8px">投稿済みの連絡（最新${NOTICE_LIMIT}件）</h3>
      <button type="button" class="btn-secondary btn-sm" data-click="refreshTeacherBoard" style="margin-bottom:10px">更新</button>
      <div id="teacher-notice-list" aria-live="polite">学年と組を選ぶと、そのクラスの連絡を確認できます。</div>
      <details id="notice-archive" style="margin-top:18px">
        <summary>パスワード廃止前の連絡（先生のみ閲覧可）</summary>
        <div id="teacher-archive-list"></div>
      </details>
    </section>
  `;
}

function refreshTeacherBoard() {
  if (state.role !== 'teacher' || state.teacherTab !== 'board') return;
  const grade = document.getElementById('notice-grade').value;
  const cls = document.getElementById('notice-class').value;
  const target = document.getElementById('teacher-notice-list');
  const archive = document.getElementById('teacher-archive-list');
  noticeFetches.delete(archive);
  archive.textContent = '学年と組を選んでください。';
  if (!noticeBoardKey(grade, cls)) {
    noticeFetches.delete(target);
    target.textContent = '学年と組を選ぶと、そのクラスの連絡を確認できます。';
    return;
  }
  if (document.getElementById('notice-archive').open) void showNoticeList(grade, cls, archive, true);
  return showNoticeList(grade, cls, target);
}

function bindTeacherBoard() {
  const form = document.getElementById('notice-form');
  const gradeEl = document.getElementById('notice-grade');
  const classEl = document.getElementById('notice-class');
  document.getElementById('notice-archive').addEventListener('toggle', event => {
    if (event.target.open && event.target.isConnected) refreshTeacherBoard();
  });
  gradeEl.addEventListener('change', refreshTeacherBoard);
  classEl.addEventListener('change', refreshTeacherBoard);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (state.role !== 'teacher' || state.teacherTab !== 'board') return;
    const [grade, cls] = [gradeEl.value, classEl.value];
    const key = noticeBoardKey(grade, cls);
    const titleEl = document.getElementById('notice-title');
    const bodyEl = document.getElementById('notice-body');
    const status = document.getElementById('notice-status');
    const button = form.querySelector('button[type=submit]');
    if (button.disabled) return;
    const [title, body] = [titleEl.value.trim(), bodyEl.value.trim()];
    if (!key || !title || !body || title.length > 80 || body.length > 2000) {
      status.textContent = '学年・組・件名・本文を確認してください。';
      return;
    }
    const fields = [gradeEl, classEl, titleEl, bodyEl, button];
    fields.forEach(el => { el.disabled = true; });
    status.textContent = '投稿中…';
    try {
      await F.addDoc(noticeCollection(key), { title, body, postedAt: F.serverTimestamp() });
      if (!form.isConnected) return;
      titleEl.value = '';
      bodyEl.value = '';
      status.textContent = `${grade}${cls}へ投稿しました。`;
      void refreshTeacherBoard();
    } catch {
      status.textContent = '投稿できませんでした。入力内容は残っています。';
    } finally {
      fields.forEach(el => { el.disabled = false; });
    }
  });
}

// --- 先生ダッシュボード ---
function showTeacher() {
  state.screen = 'teacher';
  return renderTeacher();
}

async function renderTeacher() {
  if (state.role !== 'teacher') return;
  const tab = state.teacherTab;
  const header = `
    <div class="header" style="background:linear-gradient(135deg,#7c3aed,#9333ea)">
      <h1>👩‍🏫 先生ダッシュボード</h1>
      <button class="btn-secondary btn-sm" data-click="logout">ログアウト</button>
    </div>`;

  let content = '';
  if (tab === 'words') {
    content = await renderTeacherWords();
  } else if (tab === 'pattern') {
    content = renderTeacherPattern();
  } else if (tab === 'settings') {
    content = renderTeacherSettings();
  } else if (tab === 'board') {
    content = renderTeacherBoard();
  }

  if (state.role !== 'teacher' || state.teacherTab !== tab) return;
  render(`
    ${header}
    <div class="container">
      <div class="teacher-tabs">
        <button class="${tab === 'words' ? 'active' : 'inactive'}" data-click="teacherTab" data-arg="words">単語管理</button>
        <button class="${tab === 'pattern' ? 'active' : 'inactive'}" data-click="teacherTab" data-arg="pattern">文型パズル</button>
        <button class="${tab === 'board' ? 'active' : 'inactive'}" data-click="teacherTab" data-arg="board">掲示板</button>
        <button class="${tab === 'settings' ? 'active' : 'inactive'}" data-click="teacherTab" data-arg="settings">設定</button>
      </div>
      ${content}
    </div>
  `);
  if (tab === 'pattern') await loadPatternList();
  if (tab === 'words') await loadWordList();
  if (tab === 'board') bindTeacherBoard();
}

window.teacherTab = (tab) => {
  state.teacherTab = tab;
  return renderTeacher();
};

async function renderTeacherWords() {
  return `
    <div class="card" style="margin-bottom:20px">
      <h3 style="margin-bottom:16px;color:#7c3aed">📖 単語を追加</h3>
      <div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:12px;margin-bottom:12px">
        <div class="form-group" style="margin:0">
          <label>学年</label>
          <select id="add-grade">
            ${CONFIG.grades.map(g => `<option value="${g}">${g}</option>`).join('')}
          </select>
        </div>
        <div class="form-group" style="margin:0">
          <label>クラス</label>
          <select id="add-class">
            ${CONFIG.classes.map(c => `<option value="${c}">${c}</option>`).join('')}
          </select>
        </div>
        <div class="form-group" style="margin:0">
          <label>レッスン</label>
          <select id="add-lesson">
            ${CONFIG.lessons.map(l => `<option value="${l}">${l}</option>`).join('')}
          </select>
        </div>
      </div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;margin-bottom:12px">
        <div class="form-group" style="margin:0">
          <label>英語</label>
          <input type="text" id="add-en" placeholder="例: apple">
        </div>
        <div class="form-group" style="margin:0">
          <label>日本語訳</label>
          <input type="text" id="add-ja" placeholder="例: リンゴ">
        </div>
      </div>
      <div style="display:flex;gap:10px;align-items:center">
        <button class="btn-primary" data-click="addWord">➕ 追加</button>
        <button class="btn-danger" data-click="deleteLesson">🗑️ このレッスンを一括削除</button>
      </div>
      <p id="add-msg" style="margin-top:8px;font-size:.9rem;min-height:18px"></p>

      <hr style="margin:20px 0;border:none;border-top:1px solid #f1f5f9">
      <h4 style="color:#7c3aed;margin-bottom:8px">📂 他のクラスからコピー</h4>
      <p style="color:var(--muted);font-size:.85rem;margin-bottom:8px">別のクラス・レッスンに登録済みの単語をそのままコピーできます</p>
      <div style="display:grid;grid-template-columns:1fr 1fr 1fr auto;gap:10px;align-items:end">
        <div class="form-group" style="margin:0">
          <label>コピー元 学年</label>
          <select id="copy-grade">
            ${CONFIG.grades.map(g => `<option value="${g}">${g}</option>`).join('')}
          </select>
        </div>
        <div class="form-group" style="margin:0">
          <label>コピー元 クラス</label>
          <select id="copy-class">
            ${CONFIG.classes.map(c => `<option value="${c}">${c}</option>`).join('')}
          </select>
        </div>
        <div class="form-group" style="margin:0">
          <label>コピー元 レッスン</label>
          <select id="copy-lesson">
            ${CONFIG.lessons.map(l => `<option value="${l}">${l}</option>`).join('')}
          </select>
        </div>
        <button class="btn-primary" style="white-space:nowrap" data-click="copyWords">コピー実行</button>
      </div>
      <p id="copy-msg" style="margin-top:8px;font-size:.9rem;min-height:18px"></p>

      <hr style="margin:20px 0;border:none;border-top:1px solid #f1f5f9">
      <h4 style="color:#7c3aed;margin-bottom:8px">📋 まとめて貼り付け</h4>
      <p style="color:var(--muted);font-size:.85rem;margin-bottom:8px">1行に「英語,日本語」の形式で複数行まとめて入力できます</p>
      <textarea id="bulk-input" rows="5" placeholder="apple,リンゴ&#10;book,本&#10;cat,ネコ"></textarea>
      <button class="btn-primary" style="margin-top:8px" data-click="addBulkWords">まとめて追加</button>
      <p id="bulk-msg" style="margin-top:8px;font-size:.9rem;min-height:18px"></p>
    </div>

    <div class="card">
      <h3 style="margin-bottom:16px;color:#7c3aed">📚 登録済み単語一覧</h3>
      <div id="word-list-container">読み込み中…</div>
    </div>
  `;
}

window.addWord = async () => {
  const grade = document.getElementById('add-grade').value;
  const cls   = document.getElementById('add-class').value;
  const lesson = document.getElementById('add-lesson').value;
  const en = document.getElementById('add-en').value.trim();
  const ja = document.getElementById('add-ja').value.trim();
  const msg = document.getElementById('add-msg');
  if (!en || !ja) { msg.textContent = '英語と日本語を入力してください'; msg.style.color = 'red'; return; }
  await F.addDoc(F.collection(db, 'words'), { grade, class: cls, lesson, en, ja, createdAt: Date.now() });
  _wordsCache.clear();
  msg.textContent = `「${en}」を追加しました！`;
  msg.style.color = 'green';
  document.getElementById('add-en').value = '';
  document.getElementById('add-ja').value = '';
  document.getElementById('add-en').focus();
  loadWordList();
};

window.deleteLesson = async () => {
  const grade  = document.getElementById('add-grade').value;
  const cls    = document.getElementById('add-class').value;
  const lesson = document.getElementById('add-lesson').value;
  const words  = await getWords(grade, cls, lesson);
  if (words.length === 0) {
    document.getElementById('add-msg').textContent = 'この条件に単語が登録されていません';
    document.getElementById('add-msg').style.color = 'orange';
    return;
  }
  if (!confirm(`${grade} ${cls} ${lesson} の単語 ${words.length}件を全て削除しますか？\nこの操作は元に戻せません。`)) return;
  await Promise.all(words.map(w => F.deleteDoc(F.doc(db, 'words', w.id)))); // 並列削除で高速化
  _wordsCache.clear();
  const msg = document.getElementById('add-msg');
  msg.textContent = `${words.length}件を削除しました`;
  msg.style.color = 'green';
  loadWordList();
};

window.copyWords = async () => {
  const fromGrade  = document.getElementById('copy-grade').value;
  const fromClass  = document.getElementById('copy-class').value;
  const fromLesson = document.getElementById('copy-lesson').value;
  const toGrade    = document.getElementById('add-grade').value;
  const toClass    = document.getElementById('add-class').value;
  const toLesson   = document.getElementById('add-lesson').value;
  const msg = document.getElementById('copy-msg');

  if (fromGrade === toGrade && fromClass === toClass && fromLesson === toLesson) {
    msg.textContent = 'コピー元とコピー先が同じです'; msg.style.color = 'red'; return;
  }

  const words = await getWords(fromGrade, fromClass, fromLesson);
  if (words.length === 0) {
    msg.textContent = 'コピー元に単語が登録されていません'; msg.style.color = 'red'; return;
  }

  // 既存の単語と重複チェック
  const existing = await getWords(toGrade, toClass, toLesson);
  const existingSet = new Set(existing.map(w => w.en.toLowerCase()));

  const toCopy = words.filter(w => !existingSet.has(w.en.toLowerCase()));
  await Promise.all(toCopy.map(w => F.addDoc(F.collection(db, 'words'), {
    grade: toGrade, class: toClass, lesson: toLesson,
    en: w.en, ja: w.ja, createdAt: Date.now()
  }))); // 並列コピーで高速化
  const count = toCopy.length;
  _wordsCache.clear();

  msg.textContent = count > 0
    ? `${count}件コピーしました！（重複${words.length - count}件はスキップ）`
    : '全て重複のためスキップしました';
  msg.style.color = count > 0 ? 'green' : 'orange';
  loadWordList();
};

window.addBulkWords = async () => {
  const grade = document.getElementById('add-grade').value;
  const cls   = document.getElementById('add-class').value;
  const lesson = document.getElementById('add-lesson').value;
  const lines = document.getElementById('bulk-input').value.trim().split('\n');
  const msg = document.getElementById('bulk-msg');
  const items = [];
  for (const line of lines) {
    const parts = line.split(',');
    if (parts.length >= 2) {
      const en = parts[0].trim();
      const ja = parts[1].trim();
      if (en && ja) items.push({ grade, class: cls, lesson, en, ja, createdAt: Date.now() });
    }
  }
  await Promise.all(items.map(it => F.addDoc(F.collection(db, 'words'), it))); // 並列追加で高速化
  const count = items.length;
  _wordsCache.clear();
  msg.textContent = `${count}件追加しました！`;
  msg.style.color = 'green';
  document.getElementById('bulk-input').value = '';
  loadWordList();
};

async function loadWordList() {
  const container = document.getElementById('word-list-container');
  if (!container) return;
  const words = (await getAllWords()).filter(w => w.kind !== 'pattern');
  if (words.length === 0) { container.innerHTML = '<p style="color:var(--muted)">まだ単語が登録されていません</p>'; return; }

  // グループ化
  const groups = {};
  words.forEach(w => {
    const key = `${w.grade} ${w.class} ${w.lesson}`;
    if (!groups[key]) groups[key] = [];
    groups[key].push(w);
  });

  container.innerHTML = Object.entries(groups).sort(([a],[b]) => a.localeCompare(b)).map(([key, ws]) => `
    <div class="lesson-group">
      <h4>${key} (${ws.length}語)</h4>
      <table class="word-list-table">
        <thead><tr><th>英語</th><th>日本語</th><th></th></tr></thead>
        <tbody>
          ${ws.map(w => `
            <tr>
              <td><strong>${escapeHtml(w.en)}</strong></td>
              <td>${escapeHtml(w.ja)}</td>
              <td><button class="btn-danger btn-sm" data-click="removeWord" data-arg="${escapeHtml(w.id)}">削除</button></td>
            </tr>
          `).join('')}
        </tbody>
      </table>
    </div>
  `).join('');
}

window.removeWord = async (id) => {
  if (!confirm('この単語を削除しますか？')) return;
  await deleteWord(id);
  toast('削除しました');
  loadWordList();
};

// ===== 先生：苦手分析（生徒がよく間違う単語） =====

// ===== 先生：文型パズル管理 =====
function renderTeacherPattern() {
  return `
    <div class="card" style="margin-bottom:20px">
      <h3 style="margin-bottom:12px;color:#7c3aed">🧩 文型パズルの文を追加</h3>
      <div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:12px;margin-bottom:12px">
        <div class="form-group" style="margin:0">
          <label>学年</label>
          <select id="pat-grade">${CONFIG.grades.map(g => `<option value="${g}">${g}</option>`).join('')}</select>
        </div>
        <div class="form-group" style="margin:0">
          <label>クラス</label>
          <select id="pat-class">${CONFIG.classes.map(c => `<option value="${c}">${c}</option>`).join('')}</select>
        </div>
        <div class="form-group" style="margin:0">
          <label>レッスン</label>
          <select id="pat-lesson">${CONFIG.lessons.map(l => `<option value="${l}">${l}</option>`).join('')}</select>
        </div>
      </div>

      <div class="note" style="background:#f5f3ff;border-color:#7c3aed;margin-bottom:12px">
        <p style="color:#5b21b6;font-size:.85rem;line-height:1.7">
          📌 <strong>入力のしかた</strong>：1行に1文。<br>
          <code>日本語の意味 | 単語[役割] 単語[役割] …</code><br>
          役割は <strong>S</strong>（主語）／<strong>V</strong>（動詞）／<strong>O</strong>（目的語）／<strong>C</strong>（補語）／<strong>AUX</strong>（助動詞・否定・be動詞）／<strong>M</strong>（修飾語：時・場所・疑問詞など）<br>
          複数の単語をまとめて1枚にできます（例：<code>The apple[S]</code>）。<br>
          全角の ［Ｓ］ や ｜ で入力しても自動で変換されるので大丈夫です。
        </p>
      </div>

      <p style="color:var(--muted);font-size:.85rem;margin-bottom:6px">記入例：</p>
      <pre style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;padding:10px;font-size:.82rem;overflow-x:auto;margin-bottom:12px">私は野球をします。 | I[S] play[V] baseball.[O]
そのリンゴは甘い。 | The apple[S] is[V] sweet.[C]
私はテニスをしません。 | I[S] do not[AUX] play[V] tennis.[O]
昨日、多くの人が大豆肉を買っていました。 | Many people[S] were buying[V] soy meat[O] yesterday.[M]
なぜそれは環境に優しいのですか。 | Why[M] is[V] it[S] eco-friendly?[C]</pre>

      <textarea id="pat-input" rows="6" placeholder="私は野球をします。 | I[S] play[V] baseball.[O]"></textarea>
      <div style="display:flex;gap:10px;margin-top:8px;flex-wrap:wrap">
        <button class="btn-primary" data-click="addPatternSentences">➕ まとめて追加</button>
        <button class="btn-danger" data-click="deleteAllPatterns">🗑️ このレッスンの文を一括削除</button>
      </div>
      <p id="pat-msg" style="margin-top:8px;font-size:.9rem;min-height:18px"></p>

      <hr style="margin:20px 0;border:none;border-top:1px solid #f1f5f9">
      <h4 style="color:#7c3aed;margin-bottom:8px">📂 他のクラスからコピー</h4>
      <p style="color:var(--muted);font-size:.85rem;margin-bottom:8px">別のクラス・レッスンに登録済みの文を、上で選んだ「学年・クラス・レッスン」へそのままコピーします</p>
      <div style="display:grid;grid-template-columns:1fr 1fr 1fr auto;gap:10px;align-items:end">
        <div class="form-group" style="margin:0">
          <label>コピー元 学年</label>
          <select id="pat-copy-grade">${CONFIG.grades.map(g => `<option value="${g}">${g}</option>`).join('')}</select>
        </div>
        <div class="form-group" style="margin:0">
          <label>コピー元 クラス</label>
          <select id="pat-copy-class">${CONFIG.classes.map(c => `<option value="${c}">${c}</option>`).join('')}</select>
        </div>
        <div class="form-group" style="margin:0">
          <label>コピー元 レッスン</label>
          <select id="pat-copy-lesson">${CONFIG.lessons.map(l => `<option value="${l}">${l}</option>`).join('')}</select>
        </div>
        <button class="btn-primary" style="white-space:nowrap" data-click="copyPatterns">コピー実行</button>
      </div>
      <p id="pat-copy-msg" style="margin-top:8px;font-size:.9rem;min-height:18px"></p>
    </div>

    <div class="card">
      <h3 style="margin-bottom:16px;color:#7c3aed">📚 登録済みの文（このレッスン）</h3>
      <p style="color:var(--muted);font-size:.85rem;margin-bottom:10px">上の「学年・クラス・レッスン」を切り替えて「一覧を更新」を押すと、その内容が表示されます</p>
      <button class="btn-secondary btn-sm" data-click="loadPatternList" style="margin-bottom:12px">🔄 一覧を更新</button>
      <div id="pattern-list-container">読み込み中…</div>
    </div>
  `;
}

// 全角記号を半角に直す（日本語入力のまま打っても大丈夫にする）
function normalizePatternLine(line) {
  return String(line)
    .replace(/［/g, '[').replace(/］/g, ']')   // 全角カッコ
    .replace(/｜/g, '|')                        // 全角パイプ
    .replace(/【/g, '[').replace(/】/g, ']')   // 隅付きカッコで書く先生対策
    .replace(/[Ａ-Ｚａ-ｚ]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0)) // 全角英字→半角
    .replace(/　/g, ' ');                   // 全角スペース→半角
}

// 1行をパース： "日本語 | I[S] play[V] baseball.[O]"
// 戻り値: { ok:true, hint, chunks, pattern } または { ok:false, reason }
function parsePatternLine(rawLine) {
  const line = normalizePatternLine(rawLine);
  const parts = line.split('|');
  if (parts.length < 2) return { ok: false, reason: '「|」（縦棒）がありません' };
  const hint = parts[0].trim();
  const body = parts.slice(1).join('|').trim();
  if (!hint) return { ok: false, reason: '日本語の意味が空です' };
  if (!body) return { ok: false, reason: '英文が空です' };

  // カッコの対応チェック
  const opens = (body.match(/\[/g) || []).length;
  const closes = (body.match(/\]/g) || []).length;
  if (opens !== closes) return { ok: false, reason: `[ と ] の数が合いません（[ が${opens}個、] が${closes}個）` };
  if (opens === 0) return { ok: false, reason: '役割タグ [S] [V] などがありません' };

  const chunks = [];
  // タグの直後のピリオド・？などは前のカードにくっつける（例: yesterday[M]. → 「yesterday.」）
  const re = /([^\[\]]+)\[([A-Za-z]+)\]([.,!?;:。、！？'"”）)]*)/g;
  let m;
  while ((m = re.exec(body)) !== null) {
    const text = (m[1].trim() + (m[3] || '')).trim();
    const role = m[2].toUpperCase();
    if (!m[1].trim()) return { ok: false, reason: `[${m[2]}] の前に単語がありません` };
    if (!PAT_ROLES.includes(role)) {
      return { ok: false, reason: `[${m[2]}] は使えない役割です（使えるのは ${PAT_ROLES.join(' / ')}）` };
    }
    chunks.push({ text, role });
  }
  if (chunks.length < 2) return { ok: false, reason: 'カードが2枚以上必要です（タグ付きの単語が足りません）' };

  // タグの外に文字が残っていないかチェック（句切れミスの早期発見）
  const leftover = body.replace(re, '').replace(/\s+/g, '');
  if (leftover) return { ok: false, reason: `タグが付いていない部分があります：「${leftover}」` };

  const pattern = chunks.map(c => c.role).join(' + ');
  return { ok: true, hint, chunks, pattern };
}

window.addPatternSentences = async () => {
  const grade  = document.getElementById('pat-grade').value;
  const cls    = document.getElementById('pat-class').value;
  const lesson = document.getElementById('pat-lesson').value;
  const raw    = document.getElementById('pat-input').value;
  const msg    = document.getElementById('pat-msg');
  const lines  = raw.split('\n').map(l => l.trim()).filter(Boolean);

  if (lines.length === 0) { msg.textContent = '文を入力してください'; msg.style.color = 'red'; return; }

  let ok = 0; const errors = [];
  for (const line of lines) {
    const parsed = parsePatternLine(line);
    if (!parsed.ok) { errors.push({ line, reason: parsed.reason }); continue; }
    await F.addDoc(F.collection(db, 'words'), {
      kind: 'pattern',
      grade, class: cls, lesson,
      ja: parsed.hint,
      chunks: parsed.chunks,
      pattern: parsed.pattern,
      createdAt: Date.now(),
    });
    ok++;
  }

  if (errors.length === 0) {
    msg.textContent = `${ok}文を追加しました！`;
    msg.style.color = 'green';
    document.getElementById('pat-input').value = '';
  } else {
    const esc = t => String(t).replace(/</g, '&lt;');
    msg.innerHTML = `${ok}文を追加。${errors.length}行はスキップしました：<br>` +
      errors.map(e => `<span style="color:#b91c1c;font-size:.8rem">・${esc(e.line)}<br>　→ <strong>${esc(e.reason)}</strong></span>`).join('<br>');
    msg.style.color = '#b45309';
  }
  loadPatternList();
};

async function loadPatternList() {
  const container = document.getElementById('pattern-list-container');
  if (!container) return;
  const grade  = document.getElementById('pat-grade')?.value;
  const cls    = document.getElementById('pat-class')?.value;
  const lesson = document.getElementById('pat-lesson')?.value;
  if (!grade) return;
  container.textContent = '読み込み中…';
  const pats = await getPatternsByLesson(grade, cls, lesson);
  if (pats.length === 0) {
    container.innerHTML = `<p style="color:var(--muted)">まだ登録されていません</p>`;
    return;
  }
  container.innerHTML = pats.map(p => {
    const sentence = (p.chunks || []).map(c => c.text).join(' ');
    return `<div style="display:flex;align-items:center;justify-content:space-between;gap:10px;padding:10px 12px;border-bottom:1px solid #f1f5f9">
      <div style="text-align:left">
        <div style="font-weight:700">${escapeHtml(sentence)}</div>
        <div style="font-size:.8rem;color:var(--muted)">${escapeHtml(p.ja)} ／ 型：${escapeHtml(p.pattern)}</div>
      </div>
      <button class="btn-danger btn-sm" data-click="deletePattern" data-arg="${escapeHtml(p.id)}">削除</button>
    </div>`;
  }).join('');
}

window.copyPatterns = async () => {
  const fromGrade  = document.getElementById('pat-copy-grade').value;
  const fromClass  = document.getElementById('pat-copy-class').value;
  const fromLesson = document.getElementById('pat-copy-lesson').value;
  const toGrade    = document.getElementById('pat-grade').value;
  const toClass    = document.getElementById('pat-class').value;
  const toLesson   = document.getElementById('pat-lesson').value;
  const msg = document.getElementById('pat-copy-msg');

  if (fromGrade === toGrade && fromClass === toClass && fromLesson === toLesson) {
    msg.textContent = 'コピー元とコピー先が同じです'; msg.style.color = 'red'; return;
  }

  const pats = await getPatternsByLesson(fromGrade, fromClass, fromLesson);
  if (pats.length === 0) {
    msg.textContent = 'コピー元に文が登録されていません'; msg.style.color = 'red'; return;
  }

  // コピー先の既存文と重複チェック（日本語＋英文で判定）
  const existing = await getPatternsByLesson(toGrade, toClass, toLesson);
  const keyOf = p => `${p.ja}|${(p.chunks || []).map(c => c.text).join(' ')}`;
  const existingSet = new Set(existing.map(keyOf));

  const toCopy = pats.filter(p => !existingSet.has(keyOf(p)));
  await Promise.all(toCopy.map(p => F.addDoc(F.collection(db, 'words'), {
    kind: 'pattern',
    grade: toGrade, class: toClass, lesson: toLesson,
    ja: p.ja, chunks: p.chunks, pattern: p.pattern,
    createdAt: Date.now(),
  })));
  _wordsCache.clear();

  msg.textContent = toCopy.length > 0
    ? `${toCopy.length}文コピーしました！（重複${pats.length - toCopy.length}文はスキップ）`
    : '全て重複のためスキップしました';
  msg.style.color = toCopy.length > 0 ? 'green' : 'orange';
  loadPatternList();
};

// 選択中のレッスンの文型パズル文を一括削除
window.deleteAllPatterns = async () => {
  const grade  = document.getElementById('pat-grade').value;
  const cls    = document.getElementById('pat-class').value;
  const lesson = document.getElementById('pat-lesson').value;
  const msg    = document.getElementById('pat-msg');

  const pats = await getPatternsByLesson(grade, cls, lesson);
  if (pats.length === 0) {
    msg.textContent = 'このレッスンに文は登録されていません';
    msg.style.color = 'orange';
    return;
  }
  if (!confirm(`${grade} ${cls} ${lesson} の文型パズル ${pats.length}文を全て削除しますか？\nこの操作は元に戻せません。`)) return;

  msg.textContent = '削除中…';
  msg.style.color = 'orange';
  await Promise.all(pats.map(p => F.deleteDoc(F.doc(db, 'words', p.id))));
  _wordsCache.clear();
  msg.textContent = `${pats.length}文を削除しました`;
  msg.style.color = 'green';
  loadPatternList();
};

window.deletePattern = async (id) => {
  if (!confirm('この文を削除しますか？')) return;
  await deleteWord(id);
  toast('削除しました');
  loadPatternList();
};

function renderTeacherSettings() {
  return `
    <div class="card">
      <h3 style="color:#7c3aed">⚙️ 設定</h3>
      <p>ログインの管理はFirebase Authenticationで行います。</p>
      <p>生徒の名前・出席番号・成績は保存しません。</p>
    </div>
  `;
}
// --- 共通ヘッダー ---
function header() {
  const s = state.student;
  const rank = s ? getRank(s.points) : null;
  return `
    <div class="header">
      <h1 data-click="showHome" style="cursor:pointer">📚 英単語チャレンジ</h1>
      <div class="header-right">
        ${rank ? `<span class="rank-badge">${rank.emoji} ${profileLabel(s)}</span>` : ''}
        <button id="mute-btn" class="btn-secondary btn-sm" data-click="toggleMute" title="サウンド切替">${window._sfxMuted ? '🔇' : '🔊'}</button>
        <button class="btn-secondary btn-sm" data-click="logout">ログアウト</button>
      </div>
    </div>
  `;
}


function clearLegacyStorage() {
  for (let i = localStorage.length - 1; i >= 0; i--) {
    const key = localStorage.key(i);
    if (key === 'eitanStudentId' || /^eitan(Weak|Streak|Daily)_/.test(key)) localStorage.removeItem(key);
  }
}

try { clearLegacyStorage(); } catch {}
window.addEventListener('pageshow', event => {
  if (event.persisted) location.reload();
});
const actions = {
  showLogin: value => { if (!loginPending) showLogin(value); },
  typeWeak: () => startTypingHint(getWeakWords(), []),
  quizWeak: () => startQuiz(getWeakWords(), []),
  showHome: () => showHome(),
  showLessonSelect: value => showLessonSelect(value),
  startPattern: () => startPattern(),
  showWeakMenu: () => showWeakMenu(),
  showMyRecords: () => showMyRecords(),
  showStudentBoard: () => showStudentBoard(),
  refreshTeacherBoard: () => refreshTeacherBoard(),
  toggleLesson: (value, el) => toggleLesson(value, el),
  startActivity: () => startActivity(),
  checkTyping: () => checkTyping(),
  handleTypingKey: (_, el, event) => handleTypingKey(event),
  showHint: () => showHint(),
  skipWord: () => skipWord(),
  focusTyping: () => document.getElementById('type-input')?.focus(),
  skipTypingHint: () => skipTypingHint(),
  checkTypingHint: () => checkTypingHint(),
  handleTypingHintKey: (_, el, event) => handleTypingHintKey(event),
  answerQuiz: (_, el) => answerQuiz(el),
  stopShooter: () => stopShooter(),
  selectMemCard: value => selectMemCard(value),
  quitMemory: () => quitMemory(),
  startPOP: () => startPOP(),
  drawCard: () => drawCard(),
  resolvePOP: () => resolvePOP(),
  speakWord: value => speakWord(value),
  cardResult: value => cardResult(value === 'true'),
  endPOP: () => { if (confirm('ゲームを終了しますか？')) showPOPResult(false); },
  restartPOP: () => showPOPSetup(state.popWords),
  patternMode: value => patternMode(value),
  togglePatternLesson: (value, el) => togglePatternLesson(value, el),
  startPatternTextbook: () => startPatternTextbook(),
  patternMove: (_, el) => patternMove(el),
  renderPattern: () => renderPattern(),
  dismissPopup: (_, el) => el.closest('.rankup-popup')?.remove(),
  logout: () => logout(),
  teacherTab: value => teacherTab(value),
  addWord: () => addWord(),
  deleteLesson: () => deleteLesson(),
  copyWords: () => copyWords(),
  addBulkWords: () => addBulkWords(),
  removeWord: value => removeWord(value),
  addPatternSentences: () => addPatternSentences(),
  deleteAllPatterns: () => deleteAllPatterns(),
  copyPatterns: () => copyPatterns(),
  loadPatternList: () => loadPatternList(),
  deletePattern: value => deletePattern(value),
  toggleMute: () => toggleMute(),
};


function showActionError() {
  toast('操作を完了できませんでした。通信やログイン状況を確認してください。');
}

for (const type of ['click', 'input', 'keydown']) {
  document.addEventListener(type, event => {
    const el = event.target.closest?.('[data-' + type + ']');
    if (!el) return;
    const name = el.dataset[type];
    if (!Object.hasOwn(actions, name)) return;
    try {
      Promise.resolve(actions[name](el.dataset.arg, el, event)).catch(showActionError);
    } catch {
      showActionError();
    }
  });
}
restoreLogin();
