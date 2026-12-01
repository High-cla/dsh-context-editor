// M0 probe: drive the real installed Session API from a standalone ESM script.
import * as dshSession from 'file:///C:/Users/11/AppData/Roaming/npm/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-session/lib/index.js'

const { Session } = dshSession as any
console.log('session exports:', Object.keys(dshSession).filter((k) => /^[A-Z]/.test(k)).slice(0, 20).join(','))

const session = Session.create('recon-probe')
console.log('ctor:', session.constructor.name)
console.log('surface nodes:', session.surface.nodes.length)
console.log('log length:', session.log.length)
