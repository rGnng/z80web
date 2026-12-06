(function (root) {
  'use strict';

  const R8 = ['B', 'C', 'D', 'E', 'H', 'L', '(HL)', 'A'];
  const RP = ['BC', 'DE', 'HL', 'SP'];
  const RP2 = ['BC', 'DE', 'HL', 'AF'];
  const CC = ['NZ', 'Z', 'NC', 'C', 'PO', 'PE', 'P', 'M'];
  const ALU = ['ADD A,', 'ADC A,', 'SUB ', 'SBC A,', 'AND ', 'XOR ', 'OR ', 'CP '];
  const ROT = ['RLC', 'RRC', 'RL', 'RR', 'SLA', 'SRA', 'SLL', 'SRL'];

  function h2(v) { return (v & 0xFF).toString(16).toUpperCase().padStart(2, '0'); }
  function h4(v) { return (v & 0xFFFF).toString(16).toUpperCase().padStart(4, '0'); }
  function s8(v) { return v < 128 ? v : v - 256; }
  function dispStr(d) { return d >= 0 ? '+$' + h2(d) : '-$' + h2(-d); }

  function portTag(port) {
    port &= 0xFF;
    if (port === 0xF0 || port === 0xF1 || port === 0xF2) return 'FM';
    if (port >= 0x80 && port < 0xC0) return 'VDP';
    if (port >= 0x40 && port < 0x80) return 'PSG';
    if (port === 0x3E || port === 0x3F) return 'MEM';
    if (port >= 0xC0) return 'PAD';
    return '';
  }

  function disassemble(read, addr) {
    addr &= 0xFFFF;
    const raw = [];
    const rd = (off) => {
      const b = read((addr + off) & 0xFFFF) & 0xFF;
      raw.push(b);
      return b;
    };
    const rd16 = (off) => {
      const lo = rd(off);
      const hi = rd(off + 1);
      return lo | (hi << 8);
    };

    const op = rd(0);
    let text = 'NOP';
    let kind = 'mem'; // 'io' | 'ctrl' | 'alu' | 'mem'
    let tag = '';

    if (op === 0xCB) {
      const cb = rd(1);
      const x = cb >> 6, y = (cb >> 3) & 7, z = cb & 7;
      kind = 'alu';
      if (x === 0) text = `${ROT[y]} ${R8[z]}`;
      else if (x === 1) text = `BIT ${y},${R8[z]}`;
      else if (x === 2) text = `RES ${y},${R8[z]}`;
      else text = `SET ${y},${R8[z]}`;
    } else if (op === 0xED) {
      const ed = rd(1);
      const x = ed >> 6, y = (ed >> 3) & 7, z = ed & 7;
      const p = y >> 1, q = y & 1;
      if (x === 1) {
        if (z === 0) { text = y === 6 ? 'IN (C)' : `IN ${R8[y]},(C)`; kind = 'io'; tag = 'I/O'; }
        else if (z === 1) { text = y === 6 ? 'OUT (C),0' : `OUT (C),${R8[y]}`; kind = 'io'; tag = 'I/O'; }
        else if (z === 2) { text = (q ? 'ADC' : 'SBC') + ` HL,${RP[p]}`; kind = 'alu'; }
        else if (z === 3) { const nn = rd16(2); text = q ? `LD ${RP[p]},($${h4(nn)})` : `LD ($${h4(nn)}),${RP[p]}`; }
        else if (z === 4) { text = 'NEG'; kind = 'alu'; }
        else if (z === 5) { text = y === 1 ? 'RETI' : 'RETN'; kind = 'ctrl'; }
        else if (z === 6) { text = `IM ${(y === 0 || y === 4) ? 0 : (y === 2 || y === 6) ? 1 : 2}`; kind = 'ctrl'; }
        else {
          const ops7 = ['LD I,A', 'LD R,A', 'LD A,I', 'LD A,R', 'RRD', 'RLD', 'NOP', 'NOP'];
          text = ops7[y];
        }
      } else if (x === 2 && z <= 3 && y >= 4) {
        const blk = [
          ['LDI', 'CPI', 'INI', 'OUTI'],
          ['LDD', 'CPD', 'IND', 'OUTD'],
          ['LDIR', 'CPIR', 'INIR', 'OTIR'],
          ['LDDR', 'CPDR', 'INDR', 'OTDR']
        ];
        text = blk[y - 4][z];
        if (z >= 2) { kind = 'io'; tag = 'I/O'; }
      } else {
        text = `DB $ED,$${h2(ed)}`;
      }
    } else if (op === 0xDD || op === 0xFD) {
      const idx = op === 0xDD ? 'IX' : 'IY';
      const op2 = rd(1);
      if (op2 === 0xCB) {
        const d = s8(rd(2));
        const cb = rd(3);
        const x = cb >> 6, y = (cb >> 3) & 7;
        kind = 'alu';
        const mem = `(${idx}${dispStr(d)})`;
        if (x === 0) text = `${ROT[y]} ${mem}`;
        else if (x === 1) text = `BIT ${y},${mem}`;
        else if (x === 2) text = `RES ${y},${mem}`;
        else text = `SET ${y},${mem}`;
      } else {
        switch (op2) {
          case 0x09: text = `ADD ${idx},BC`; kind = 'alu'; break;
          case 0x19: text = `ADD ${idx},DE`; kind = 'alu'; break;
          case 0x29: text = `ADD ${idx},${idx}`; kind = 'alu'; break;
          case 0x39: text = `ADD ${idx},SP`; kind = 'alu'; break;
          case 0x21: text = `LD ${idx},$${h4(rd16(2))}`; break;
          case 0x22: text = `LD ($${h4(rd16(2))}),${idx}`; break;
          case 0x23: text = `INC ${idx}`; kind = 'alu'; break;
          case 0x2A: text = `LD ${idx},($${h4(rd16(2))})`; break;
          case 0x2B: text = `DEC ${idx}`; kind = 'alu'; break;
          case 0x34: text = `INC (${idx}${dispStr(s8(rd(2)))})`; kind = 'alu'; break;
          case 0x35: text = `DEC (${idx}${dispStr(s8(rd(2)))})`; kind = 'alu'; break;
          case 0x36: { const d = s8(rd(2)), n = rd(3); text = `LD (${idx}${dispStr(d)}),$${h2(n)}`; break; }
          case 0xE1: text = `POP ${idx}`; break;
          case 0xE3: text = `EX (SP),${idx}`; break;
          case 0xE5: text = `PUSH ${idx}`; break;
          case 0xE9: text = `JP (${idx})`; kind = 'ctrl'; break;
          case 0xF9: text = `LD SP,${idx}`; break;
          default: {
            const x = op2 >> 6, y = (op2 >> 3) & 7, z = op2 & 7;
            if (x === 1 && y === 6 && z !== 6) {
              text = `LD (${idx}${dispStr(s8(rd(2)))}),${R8[z]}`;
            } else if (x === 1 && z === 6 && y !== 6) {
              text = `LD ${R8[y]},(${idx}${dispStr(s8(rd(2)))})`;
            } else if (x === 2 && z === 6) {
              text = `${ALU[y]}(${idx}${dispStr(s8(rd(2)))})`;
              kind = 'alu';
            } else {
              text = `${idx} $${h2(op2)}`;
            }
          }
        }
      }
    } else {
      const x = op >> 6, y = (op >> 3) & 7, z = op & 7;
      const p = y >> 1, q = y & 1;

      if (x === 0) {
        switch (z) {
          case 0:
            if (y === 0) text = 'NOP';
            else if (y === 1) text = "EX AF,AF'";
            else if (y === 2) { text = `DJNZ $${h4((addr + 2 + s8(rd(1))) & 0xFFFF)}`; kind = 'ctrl'; }
            else if (y === 3) { text = `JR $${h4((addr + 2 + s8(rd(1))) & 0xFFFF)}`; kind = 'ctrl'; }
            else { text = `JR ${CC[y - 4]},$${h4((addr + 2 + s8(rd(1))) & 0xFFFF)}`; kind = 'ctrl'; }
            break;
          case 1:
            if (q === 0) text = `LD ${RP[p]},$${h4(rd16(1))}`;
            else { text = `ADD HL,${RP[p]}`; kind = 'alu'; }
            break;
          case 2:
            if (q === 0) {
              if (p === 0) text = 'LD (BC),A';
              else if (p === 1) text = 'LD (DE),A';
              else if (p === 2) text = `LD ($${h4(rd16(1))}),HL`;
              else text = `LD ($${h4(rd16(1))}),A`;
            } else {
              if (p === 0) text = 'LD A,(BC)';
              else if (p === 1) text = 'LD A,(DE)';
              else if (p === 2) text = `LD HL,($${h4(rd16(1))})`;
              else text = `LD A,($${h4(rd16(1))})`;
            }
            break;
          case 3: text = (q ? 'DEC ' : 'INC ') + RP[p]; kind = 'alu'; break;
          case 4: text = `INC ${R8[y]}`; kind = 'alu'; break;
          case 5: text = `DEC ${R8[y]}`; kind = 'alu'; break;
          case 6: text = `LD ${R8[y]},$${h2(rd(1))}`; break;
          case 7:
            text = ['RLCA', 'RRCA', 'RLA', 'RRA', 'DAA', 'CPL', 'SCF', 'CCF'][y];
            kind = 'alu';
            break;
        }
      } else if (x === 1) {
        if (y === 6 && z === 6) { text = 'HALT'; kind = 'ctrl'; }
        else text = `LD ${R8[y]},${R8[z]}`;
      } else if (x === 2) {
        text = `${ALU[y]}${R8[z]}`;
        kind = 'alu';
      } else {
        switch (z) {
          case 0: text = `RET ${CC[y]}`; kind = 'ctrl'; break;
          case 1:
            if (q === 0) text = `POP ${RP2[p]}`;
            else if (p === 0) { text = 'RET'; kind = 'ctrl'; }
            else if (p === 1) text = 'EXX';
            else if (p === 2) { text = 'JP (HL)'; kind = 'ctrl'; }
            else text = 'LD SP,HL';
            break;
          case 2: text = `JP ${CC[y]},$${h4(rd16(1))}`; kind = 'ctrl'; break;
          case 3:
            if (y === 0) { text = `JP $${h4(rd16(1))}`; kind = 'ctrl'; }
            else if (y === 2) { const n = rd(1); text = `OUT ($${h2(n)}),A`; kind = 'io'; tag = portTag(n); }
            else if (y === 3) { const n = rd(1); text = `IN A,($${h2(n)})`; kind = 'io'; tag = portTag(n); }
            else if (y === 4) text = 'EX (SP),HL';
            else if (y === 5) text = 'EX DE,HL';
            else if (y === 6) { text = 'DI'; kind = 'ctrl'; }
            else if (y === 7) { text = 'EI'; kind = 'ctrl'; }
            break;
          case 4: text = `CALL ${CC[y]},$${h4(rd16(1))}`; kind = 'ctrl'; break;
          case 5:
            if (q === 0) text = `PUSH ${RP2[p]}`;
            else { text = `CALL $${h4(rd16(1))}`; kind = 'ctrl'; }
            break;
          case 6: text = `${ALU[y]}$${h2(rd(1))}`; kind = 'alu'; break;
          case 7: text = `RST $${h2(y << 3)}`; kind = 'ctrl'; break;
        }
      }
    }

    return {
      addr,
      bytes: raw.map(h2).join(' '),
      text,
      kind,
      tag
    };
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { disassemble, portTag };
  } else {
    root.SMS = root.SMS || {};
    root.SMS.disassemble = disassemble;
    root.SMS.portTag = portTag;
  }
})(typeof globalThis !== 'undefined' ? globalThis : window);
