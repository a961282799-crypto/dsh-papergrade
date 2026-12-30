import { defineTool } from '@deepseek-ai/dsh-tools'
import { createDocumentReader, createDeepSeekGrader, createDeepSeekRecognizer } from './deepseek.mjs'
import { startPaperGrade } from './server.mjs'

export const name = 'papergrade'
export const inject = ['tools', 'llm', 'attachments', 'webServer']

// The launch tool never accepts student data. The local UI has scoped model consent.
export function apply(ctx) {
  let instance
  let disposed = false
  // The panel frames the bench. The desktop shell serves its page from the
  // `dsh-app:` scheme and the browser build from a loopback origin, so the
  // allowlist names those two; `*` would not cover the custom scheme.
  const frameAncestors = 'dsh-app: http://127.0.0.1:* http://localhost:*'
  // One bench per Host: the agent tool and the sidebar's launcher page share it.
  const start = () => {
    instance ??= startPaperGrade({
      reader: createDocumentReader(ctx),
      grader: createDeepSeekGrader(ctx),
      recognizer: createDeepSeekRecognizer(ctx),
      frameAncestors,
    }).catch(error => { instance = undefined; throw error })
    return instance
  }
  ctx.on('dispose', () => {
    disposed = true
    instance?.then(app => app.close()).catch(() => {})
  })
  ctx.tools.register(defineTool({
    name: 'papergrade_open',
    description: '打开当前电脑的本地扫描试卷阅卷台。仅打开入口，不上传文件、不查询试卷、不发送微信。请用户在浏览器中直接选 PDF。',
    parameters: {},
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    async execute() {
      if (disposed) throw new Error('阅卷插件已关闭')
      const app = await start()
      return `在运行 Harness 的同一台电脑打开：${app.url}\n在阅卷台里选 PDF，不要把任何真实试卷上传到聊天。可在阅卷台内核对分卷和收件人，授权后批量发送。`
    }
  }))
  // The sidebar entry's page asks this route for the current bench URL. It sits
  // on the Host's own origin, so the page needs no token of its own.
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/papergrade/launch',
    handler: async (_request, response) => {
      response.setHeader('Cache-Control', 'no-store')
      response.setHeader('Content-Type', 'application/json; charset=utf-8')
      if (disposed) {
        response.statusCode = 503
        response.end(JSON.stringify({ error: '阅卷插件已关闭' }))
        return
      }
      try {
        const app = await start()
        response.statusCode = 200
        response.end(JSON.stringify({ url: app.url }))
      } catch (error) {
        response.statusCode = 503
        response.end(JSON.stringify({ error: error instanceof Error ? error.message : '无法启动阅卷台' }))
      }
    },
  }))
}
