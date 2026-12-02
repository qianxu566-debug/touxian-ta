import { accountHost, requestAccount } from './account-client.js?v=42';

const imageLimit = 3;

async function prepareImage(file) {
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    const scale = Math.min(1, 2000 / Math.max(image.naturalWidth, image.naturalHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
    for (const quality of [.84, .68, .52]) {
      const data = canvas.toDataURL('image/jpeg', quality);
      if (data.startsWith('data:image/jpeg;base64,') && data.length < 4 * Math.floor(700 * 1024 / 3)) return data;
    }
    throw Error('image_too_large');
  } finally {
    URL.revokeObjectURL(url);
  }
}

export function showFeedbackPage(host, { legacyApp, apkUrl }) {
  if (host.querySelector('.feedbackPage')) return;
  const content = !accountHost() ? '<p>请在主站提交反馈。</p><a class="accountLink" href="https://touxianta.top/?mypage=feedback">打开主站反馈页</a>' : `
    <form class="feedbackForm">
      <label for="siteFeedbackText">问题描述</label>
      <textarea id="siteFeedbackText" name="message" required maxlength="2000" rows="6" placeholder="说说在哪个页面遇到了什么问题"></textarea>
      ${legacyApp ? `<p class="accountHint">上传截图需更新安卓 App。 <a href="${apkUrl}" download>下载新版</a></p>` : `
        <label for="siteFeedbackFiles">截图或照片 <span class="accountHint">选填，最多 3 张</span></label>
        <input type="file" id="siteFeedbackFiles" accept="image/*" multiple>
        <div class="feedbackImages" aria-label="已选图片"></div>`}
      <button type="submit" class="accountPrimary">提交反馈</button>
      <p class="feedbackStatus" role="status" hidden></p>
    </form>`;
  host.innerHTML = `<div class="feedbackPage accountPanel accountGate accountOperation">
    <button type="button" class="accountBack accountLink" data-mypage-back>‹ 返回</button>
    <header class="accountOperationHead"><h1>反馈问题</h1></header>
    <section class="accountSection accountFormCard">${content}</section>
  </div>`;
  const form = host.querySelector('.feedbackForm');
  if (!form) return;
  const text = form.elements.message;
  const files = form.querySelector('input[type="file"]');
  const gallery = form.querySelector('.feedbackImages');
  const status = form.querySelector('.feedbackStatus');
  const submit = form.querySelector('button[type="submit"]');
  let preparing = false;
  let sending = false;
  let images = [];
  let requestId;

  const show = (message = '', error = false) => {
    status.textContent = message;
    status.classList.toggle('accountError', error);
    status.hidden = !message;
  };
  const setBusy = () => {
    submit.disabled = preparing || sending;
    text.readOnly = sending;
    if (files) files.disabled = preparing || sending || images.length >= imageLimit;
    if (gallery) for (const remove of gallery.querySelectorAll('button')) remove.disabled = preparing || sending;
    submit.textContent = sending ? '正在提交…' : '提交反馈';
  };
  const draw = () => {
    if (!gallery) return;
    gallery.replaceChildren(...images.map((src, index) => {
      const frame = document.createElement('div');
      const picture = new Image();
      picture.alt = '截图 ' + (index + 1);
      picture.src = src;
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.textContent = '×';
      remove.setAttribute('aria-label', '移除截图 ' + (index + 1));
      remove.addEventListener('click', () => {
        images.splice(index, 1);
        requestId = null;
        draw();
        setBusy();
      });
      frame.append(picture, remove);
      return frame;
    }));
  };

  text.addEventListener('input', () => { requestId = null; show(); });
  files?.addEventListener('change', async () => {
    const selection = [...files.files].slice(0, imageLimit - images.length);
    const exceeded = files.files.length > selection.length;
    files.value = '';
    if (!selection.length) return;
    preparing = true;
    setBusy();
    show('正在处理图片…');
    const results = await Promise.allSettled(selection.map(prepareImage));
    for (const result of results) if (result.status === 'fulfilled') images.push(result.value);
    requestId = null;
    draw();
    preparing = false;
    setBusy();
    if (results.some(result => result.status === 'rejected')) show('部分图片无法读取，请重选 JPG 或 PNG。', true);
    else show(exceeded ? '已添加前 3 张以内的图片。' : '');
  });
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (preparing || sending) return;
    const message = text.value.trim();
    if (!message) { show('请填写问题描述。', true); text.focus(); return; }
    sending = true;
    setBusy();
    show(images.length ? '正在上传截图并提交反馈…' : '正在提交反馈…');
    try {
      requestId ??= crypto.randomUUID();
      await requestAccount('/feedback', {
        method:'POST', timeoutMs:45_000,
        body:{ requestId, message, images:images.map(src => src.split(',', 2)[1]) },
      });
      text.value = '';
      images = [];
      requestId = null;
      draw();
      show('反馈已提交。');
    } catch (error) {
      const message = error.code === 'try_later' ? '提交较频繁，请稍后再试。'
        : error.code === 'request_timeout' ? '等待确认超时。内容已保留，可以重试。'
        : '暂时提交不了。内容已保留，可以重试。';
      show(message, true);
    } finally {
      sending = false;
      setBusy();
    }
  });
}
