/** Commands on backends that list their own boards (labs): finding new boards and their free ports. */
import { confirm, following, type Command, type CommandGroup } from '../command.ts'

const commands: Command[] = [
  {
    name: 'lab', noBoard: true, usage: [
      'lab kinds\t可以添加的实验室种类',
      'lab add <实验室> --kind <种类>\t添加一个实验室（之后在网页的设置里完成它的设置，比如装好主机）',
      'lab remove <实验室> [--yes]\t删除一个添加的实验室和它的板子（不能有人拿着锁）',
      'lab methods <实验室> [--host <主机>] [--slot <主机>/<槽位>]\t列出实验室后端上报的发现方法、说明和字段',
      'lab discover <实验室> --method <方法> [--set 字段=值 …] [--host <主机>] [--slot <主机>/<槽位>] [--yes]\t用一个后端上报的发现方法找板子（方法可能复位没登记的线），找到一块登记一块',
      'lab compose <实验室> --method <方法> --set 字段=值 … [--host <主机>] [--slot <主机>/<槽位>]\t按后端上报的手工登记方法登记一块扫不到的板子（compose 方法；不动板子，不用确认）',
      'lab cancel <实验室>\t让正在进行的发现/重建停下（已经登记的和正在跑的那一步会留着），同 boardlab cancel lab:<实验室>',
      'lab rebuild <实验室> --host <主机> [--keep-used] [--yes]\t重新布线以后用：忘掉这台主机上发现过的板子和槽位，按现在的接线重新发现并登记；--keep-used 保留在用的板子，只重做变动的（别人拿着板子时也能用）',
    ],
    async run({ client, args, argv, flag, flags, out }) {
      if (args[0] === 'kinds') { const kinds = await client.labKinds(); return out(kinds, () => { for (const kind of kinds) console.log(`${kind.kind}\t${kind.title}：${kind.about}`) }) }
      if (args[0] === 'add' && args[1]) {
        const kind = flag('kind')
        if (!kind) throw new Error('添加实验室要指定种类：--kind <种类>（boardlab lab kinds 列出）')
        const added = await client.addLab(args[1], kind)
        return out(added, () => console.log(`添加了实验室 ${added.id}（${added.kind}）：到网页的设置里完成它的设置`))
      }
      if (args[0] === 'remove' && args[1]) {
        if (!flags.has('yes') && !(await confirm(`删除实验室 ${args[1]}？它的板子从 boardlab 里去掉。`))) throw new Error('删除实验室需要确认（交互确认或 --yes）')
        const result = await client.removeLab(args[1])
        return out(result, () => console.log(`删除了实验室 ${args[1]}`))
      }
      if (args[0] === 'rebuild' && args[1]) {
        const host = flag('host')
        if (!host) throw new Error('重建要指定主机：--host <主机>')
        const keep = flags.has('keep-used')
        const ask = keep ? `重新发现 ${host}：保留在用的板子，忘掉串口不见的，在空闲串口上找板子（会复位没人用的线）。继续？` : `重建会忘掉 ${host} 上发现过的板子和槽位并复位它们，按现在的接线重新发现。继续？`
        if (!flags.has('yes') && !(await confirm(ask))) throw new Error(`${keep ? '重新发现' : '重建'}需要确认（交互确认或 --yes）`)
        const result = await following(client, `lab:${args[1]}`, () => client.rebuildLab(args[1]!, host, keep), { cancelOnInterrupt: flags.has('cancel-on-interrupt') })
        return out(result, () => console.log(result.message))
      }
      if (args[0] === 'cancel' && args[1]) {
        const result = await client.cancel(`lab:${args[1]}`)
        return out(result, () => console.log(result.message))
      }
      if (args[0] === 'methods' && args[1]) {
        const methods = await client.discoverMethods(args[1], { host: flag('host'), slot: flag('slot') })
        return out(methods, () => {
          if (!methods.length) console.log('这个实验室现在没有可用的发现方法')
          // A method that describes a board is not a scan (the two refuse each other's method), so a lab that offers
          // both lists them apart. A lab that offers one kind needs no heading to tell them apart.
          const mixed = methods.some(method => method.compose) && methods.some(method => !method.compose)
          for (const kind of ['scan', 'compose'] as const) {
            const group = methods.filter(method => !!method.compose === (kind === 'compose'))
            if (mixed && group.length) console.log(kind === 'compose' ? '手工登记一块板子：' : '找没登记过的板子：')
            for (const method of group) {
              console.log(`${method.id}\t${method.title}：${method.about}`)
              for (const field of method.fields ?? []) {
                const options = field.options?.length ? `（${field.options.map(option => `${option.value}=${option.label}`).join('，')}）` : ''
                // What the backend says about the field travels too: a hint to type, a value it starts from, a rule.
                const hint = [field.placeholder, field.initial != null ? `默认 ${field.initial}` : null, field.note].filter(Boolean).join('；')
                console.log(`  --set ${field.id}=<${field.label}>${field.required ? ' 必填' : ''}${options}${hint ? ` — ${hint}` : ''}`)
              }
            }
          }
        })
      }
      if ((args[0] !== 'discover' && args[0] !== 'compose') || !args[1]) throw new Error('lab 子命令：kinds | add <实验室> --kind <种类> | remove <实验室> | methods <实验室> | discover <实验室> --method <方法> | compose <实验室> --method <方法> --set … | cancel <实验室> | rebuild <实验室> --host <主机>')
      const method = flag('method')
      if (!method) throw new Error('发现要指定后端上报的方法：--method <方法>（boardlab lab methods <实验室> 列出）')
      const values: Record<string, string> = {}
      for (let at = 0; at < argv.length - 1; at++) {
        if (argv[at] !== '--set') continue
        const text = argv[at + 1]!
        const split = text.indexOf('=')
        if (split < 1) throw new Error(`--set 要写成 字段=值：${text}`)
        values[text.slice(0, split)] = text.slice(split + 1)
      }
      // Describing a board touches nothing on it; finding one may reset what is wired to free lines, so that asks first.
      if (args[0] === 'compose') {
        const made = await client.composeBoard(args[1], { method, values, host: flag('host'), slot: flag('slot') })
        return out(made, () => console.log(made.message))
      }
      if (!flags.has('yes') && !(await confirm(`发现/登记会动实验室 ${args[1]} 里还没登记的端口和槽位。继续？`))) throw new Error('发现板子需要确认（交互确认或 --yes）')
      const result = await following(client, `lab:${args[1]}`, () => client.discoverLab(args[1]!, { method, values, host: flag('host'), slot: flag('slot') }), { cancelOnInterrupt: flags.has('cancel-on-interrupt') })
      out(result, () => console.log(`${result.message}${result.proposals ? '\n用 boardlab proposals 查看，boardlab proposals apply <id> [--name <板名>] 登记' : ''}`))
    },
  },
  {
    name: 'slots', noBoard: true, usage: ['slots <实验室>\t实验室里还没有板子用的串口和下载口（新接上的线），按主机列出'],
    async run({ client, args, out }) {
      if (!args[0]) throw new Error('缺少实验室名，例如 boardlab slots lab1')
      const ports = await client.labSlots(args[0])
      out(ports, () => {
        if (ports.error) console.log(`问不到实验室：${ports.error}`)
        for (const host of ports.hosts) {
          console.log(`${host.host}：${host.consoles.length || host.usb.length ? '' : '没有空闲端口'}`)
          for (const con of host.consoles) console.log(`  串口 ${con.id}  ${con.label}`)
          for (const usb of host.usb) console.log(`  下载口 ${usb.id}  ${usb.label}`)
        }
        if (!ports.hosts.length) console.log('实验室没有报告主机')
      })
    },
  },
]

export const labCommands: CommandGroup = { id: 'labs', title: '实验室', summary: '添加实验室、发现和重建、空闲端口', commands }
