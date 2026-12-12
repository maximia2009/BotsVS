import { FEEDBACK_CATEGORIES } from './feedback-store';

const labels = { integration: '接入', bug: '故障', smoothness: '流畅度', gameplay: '玩法', other: '其他' };

export function seatFeedback(matchId: string) {
  return `<div class="seat-feedback" data-feedback-path="/play/feedback/${encodeURIComponent(matchId)}" hidden>
    <button type="button" aria-haspopup="dialog" class="button-quiet">本局反馈（可选）</button>
    <span role="status"></span>
    <dialog aria-labelledby="feedback-title"><form method="dialog" autocomplete="off">
      <header><h2 id="feedback-title">本局反馈</h2><button type="button" aria-label="关闭反馈">×</button></header>
      <label>分类<select name="category" required autofocus><option value="">请选择</option>${FEEDBACK_CATEGORIES.map(value => `<option value="${value}">${labels[value]}</option>`).join('')}</select></label>
      <label>内容<textarea name="message" rows="4" required aria-describedby="feedback-help"></textarea></label>
      <p id="feedback-help" class="hint">每局一条，仅供团队查看。请勿填写私密信息。</p>
      <p role="alert"></p><button class="button-primary" type="submit">提交反馈</button>
    </form></dialog>
  </div>`;
}
