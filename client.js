window.__ModuleLoader__.load({
  id: 'dsh-papergrade',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const PANEL_ID = 'papergrade'

    const BUTTON = {
      font: 'inherit',
      fontSize: 14,
      padding: '9px 18px',
      borderRadius: 8,
      border: '1px solid rgba(127,127,127,.4)',
      background: 'transparent',
      color: 'inherit',
      textDecoration: 'none',
      display: 'inline-block',
    }

    /** The sidebar's entry glyph; the sidebar owns the row, label and selection. */
    function GradeIcon({ size = 16 }) {
      return h('svg', {
        viewBox: '0 0 16 16',
        width: size,
        height: size,
        fill: 'none',
        'aria-hidden': true,
      },
      h('path', {
        d: 'M4.5 2.5h4L12 6v6.5a1 1 0 0 1-1 1H4.5a1 1 0 0 1-1-1v-9a1 1 0 0 1 1-1Z',
        stroke: 'currentColor',
        strokeWidth: 1.3,
        strokeLinejoin: 'round',
      }),
      h('path', { d: 'M8.5 2.5V6H12', stroke: 'currentColor', strokeWidth: 1.3, strokeLinejoin: 'round' }),
      h('path', {
        d: 'm5.6 9.7 1.3 1.3 2.6-2.9',
        stroke: 'currentColor',
        strokeWidth: 1.4,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
      }))
    }

    function Centered({ children }) {
      return h('div', {
        style: {
          height: '100%',
          boxSizing: 'border-box',
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'flex-start',
          justifyContent: 'center',
          gap: 14,
          padding: '0 40px',
          color: 'inherit',
        },
      }, children)
    }

    /** The bench, framed; the frame is the page the Host just started. */
    function BenchFrame({ url }) {
      const [loaded, setLoaded] = React.useState(false)
      const [slow, setSlow] = React.useState(false)

      React.useEffect(() => {
        if (loaded) return
        const timer = setTimeout(() => setSlow(true), 5000)
        return () => clearTimeout(timer)
      }, [loaded])

      return h('div', {
        style: { flex: '1 1 auto', minHeight: 0, position: 'relative', display: 'flex', flexDirection: 'column' },
      },
      h('iframe', {
        src: url,
        title: '阅卷台',
        allow: 'clipboard-write',
        onLoad: () => setLoaded(true),
        style: {
          position: 'absolute',
          inset: 0,
          width: '100%',
          height: '100%',
          border: 0,
          display: 'block',
          background: 'transparent',
        },
      }),
      slow && !loaded ? h('div', {
        style: {
          position: 'absolute',
          left: 0,
          right: 0,
          bottom: 0,
          padding: '10px 16px',
          fontSize: 12,
          lineHeight: 1.7,
          background: 'var(--dsw-alias-bg-base, #fff)',
          borderTop: '1px solid rgba(127,127,127,.25)',
        },
      }, '内嵌页面没有加载完成，可以',
      h('a', { href: url, target: '_blank', rel: 'noopener noreferrer', style: { color: 'inherit', margin: '0 4px' } }, '在新窗口打开'),
      '。') : null)
    }

    function LauncherPage() {
      const [state, setState] = React.useState({ phase: 'loading' })
      const request = React.useRef(0)

      const load = React.useCallback(async () => {
        const ticket = ++request.current
        setState(current => current.phase === 'ready' ? current : { phase: 'loading' })
        try {
          const response = await fetch('/papergrade/launch', { headers: { accept: 'application/json' } })
          const data = await response.json().catch(() => ({}))
          if (ticket !== request.current) return
          if (!response.ok || typeof data.url !== 'string') {
            throw new Error(data.error || `无法启动阅卷台（${response.status}）`)
          }
          setState({ phase: 'ready', url: data.url })
        } catch (error) {
          if (ticket !== request.current) return
          setState({ phase: 'error', message: error instanceof Error ? error.message : '无法启动阅卷台' })
        }
      }, [])

      React.useEffect(() => {
        void load()
        return () => { request.current += 1 }
      }, [load])

      if (state.phase === 'ready') {
        return h(BenchFrame, { url: state.url })
      }

      if (state.phase === 'error') {
        return h(Centered, null,
          h('p', { style: { margin: 0, lineHeight: 1.7, color: 'var(--dsw-alias-text-danger, #c0392b)' } }, state.message),
          h('button', {
            type: 'button',
            onClick: () => { void load() },
            style: { ...BUTTON, cursor: 'pointer' },
          }, '重试'))
      }

      return h(Centered, null,
        h('p', { style: { margin: 0, lineHeight: 1.7, opacity: 0.65 } }, '正在启动本机阅卷台…'))
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: PANEL_ID,
        }, LauncherPage))
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: PANEL_ID,
          order: 60,
          label: () => '阅卷台',
        }, GradeIcon))
      },
    }
  },
})
