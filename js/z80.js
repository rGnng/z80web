(function (root) {
  'use strict';

  // Flag bit masks
  const FLAG_C  = 0x01;
  const FLAG_N  = 0x02;
  const FLAG_PV = 0x04;
  const FLAG_3  = 0x08;
  const FLAG_H  = 0x10;
  const FLAG_5  = 0x20;
  const FLAG_Z  = 0x40;
  const FLAG_S  = 0x80;

  // Precomputed lookup tables for fast, accurate flag calculation
  const SZ_TABLE = new Uint8Array(256);
  const SZP_TABLE = new Uint8Array(256);
  const PARITY_TABLE = new Uint8Array(256);

  for (let i = 0; i < 256; i++) {
    let sz = (i & (FLAG_S | FLAG_5 | FLAG_3)) | (i === 0 ? FLAG_Z : 0);
    SZ_TABLE[i] = sz;
    let p = 0;
    for (let b = 0; b < 8; b++) p ^= (i >> b) & 1;
    PARITY_TABLE[i] = p === 0 ? FLAG_PV : 0;
    SZP_TABLE[i] = sz | PARITY_TABLE[i];
  }

  class Z80 {
    constructor(bus) {
      this.bus = bus; // { read(addr), write(addr, val), in(port), out(port, val) }
      this.reset();
    }

    reset() {
      this.a = 0xFF; this.f = 0xFF;
      this.b = 0; this.c = 0;
      this.d = 0; this.e = 0;
      this.h = 0; this.l = 0;

      this.a_ = 0; this.f_ = 0;
      this.b_ = 0; this.c_ = 0;
      this.d_ = 0; this.e_ = 0;
      this.h_ = 0; this.l_ = 0;

      this.ix = 0xFFFF;
      this.iy = 0xFFFF;
      this.sp = 0xDFF0;
      this.pc = 0x0000;

      this.i = 0;
      this.r = 0;
      this.iff1 = false;
      this.iff2 = false;
      this.im = 0;
      this.halted = false;
      this.eiDelay = false;

      this.irqLine = false;
      this.nmiPending = false;
    }

    // Helpers
    rd(addr) { return this.bus.read(addr & 0xFFFF) & 0xFF; }
    wr(addr, val) { this.bus.write(addr & 0xFFFF, val & 0xFF); }
    rd16(addr) { return this.rd(addr) | (this.rd((addr + 1) & 0xFFFF) << 8); }
    wr16(addr, val) { this.wr(addr, val & 0xFF); this.wr((addr + 1) & 0xFFFF, (val >> 8) & 0xFF); }

    fetch() {
      const v = this.rd(this.pc);
      this.pc = (this.pc + 1) & 0xFFFF;
      return v;
    }
    fetch16() {
      const lo = this.fetch();
      const hi = this.fetch();
      return lo | (hi << 8);
    }
    fetchSigned() {
      const v = this.fetch();
      return v < 128 ? v : v - 256;
    }
    incR() {
      this.r = (this.r & 0x80) | ((this.r + 1) & 0x7F);
    }

    push(val) {
      this.sp = (this.sp - 1) & 0xFFFF;
      this.wr(this.sp, (val >> 8) & 0xFF);
      this.sp = (this.sp - 1) & 0xFFFF;
      this.wr(this.sp, val & 0xFF);
    }
    pop() {
      const lo = this.rd(this.sp);
      this.sp = (this.sp + 1) & 0xFFFF;
      const hi = this.rd(this.sp);
      this.sp = (this.sp + 1) & 0xFFFF;
      return lo | (hi << 8);
    }

    getAF() { return (this.a << 8) | this.f; }
    setAF(v) { this.a = (v >> 8) & 0xFF; this.f = v & 0xFF; }
    getBC() { return (this.b << 8) | this.c; }
    setBC(v) { this.b = (v >> 8) & 0xFF; this.c = v & 0xFF; }
    getDE() { return (this.d << 8) | this.e; }
    setDE(v) { this.d = (v >> 8) & 0xFF; this.e = v & 0xFF; }
    getHL() { return (this.h << 8) | this.l; }
    setHL(v) { this.h = (v >> 8) & 0xFF; this.l = v & 0xFF; }

    getReg8(idx) {
      switch (idx) {
        case 0: return this.b;
        case 1: return this.c;
        case 2: return this.d;
        case 3: return this.e;
        case 4: return this.h;
        case 5: return this.l;
        case 6: return this.rd(this.getHL());
        case 7: return this.a;
      }
      return 0;
    }
    setReg8(idx, val) {
      val &= 0xFF;
      switch (idx) {
        case 0: this.b = val; break;
        case 1: this.c = val; break;
        case 2: this.d = val; break;
        case 3: this.e = val; break;
        case 4: this.h = val; break;
        case 5: this.l = val; break;
        case 6: this.wr(this.getHL(), val); break;
        case 7: this.a = val; break;
      }
    }

    getRP(idx) {
      switch (idx) {
        case 0: return this.getBC();
        case 1: return this.getDE();
        case 2: return this.getHL();
        case 3: return this.sp;
      }
      return 0;
    }
    setRP(idx, val) {
      val &= 0xFFFF;
      switch (idx) {
        case 0: this.setBC(val); break;
        case 1: this.setDE(val); break;
        case 2: this.setHL(val); break;
        case 3: this.sp = val; break;
      }
    }
    getRP2(idx) {
      return idx === 3 ? this.getAF() : this.getRP(idx);
    }
    setRP2(idx, val) {
      if (idx === 3) this.setAF(val); else this.setRP(idx, val);
    }

    checkCond(cc) {
      switch (cc) {
        case 0: return (this.f & FLAG_Z) === 0;
        case 1: return (this.f & FLAG_Z) !== 0;
        case 2: return (this.f & FLAG_C) === 0;
        case 3: return (this.f & FLAG_C) !== 0;
        case 4: return (this.f & FLAG_PV) === 0;
        case 5: return (this.f & FLAG_PV) !== 0;
        case 6: return (this.f & FLAG_S) === 0;
        case 7: return (this.f & FLAG_S) !== 0;
      }
      return false;
    }

    // ALU 8-bit
    add8(v, carry) {
      const a = this.a;
      const sum = a + v + carry;
      const res = sum & 0xFF;
      const half = ((a & 0x0F) + (v & 0x0F) + carry) > 0x0F ? FLAG_H : 0;
      const ovf = ((~(a ^ v) & (a ^ res)) & 0x80) ? FLAG_PV : 0;
      const c = sum > 0xFF ? FLAG_C : 0;
      this.a = res;
      this.f = SZ_TABLE[res] | half | ovf | c;
    }
    sub8(v, carry) {
      const a = this.a;
      const diff = a - v - carry;
      const res = diff & 0xFF;
      const half = ((a & 0x0F) - (v & 0x0F) - carry) < 0 ? FLAG_H : 0;
      const ovf = (((a ^ v) & (a ^ res)) & 0x80) ? FLAG_PV : 0;
      const c = diff < 0 ? FLAG_C : 0;
      this.a = res;
      this.f = SZ_TABLE[res] | FLAG_N | half | ovf | c;
    }
    cp8(v) {
      const a = this.a;
      const diff = a - v;
      const res = diff & 0xFF;
      const half = ((a & 0x0F) - (v & 0x0F)) < 0 ? FLAG_H : 0;
      const ovf = (((a ^ v) & (a ^ res)) & 0x80) ? FLAG_PV : 0;
      const c = diff < 0 ? FLAG_C : 0;
      this.f = (SZ_TABLE[res] & (FLAG_S | FLAG_Z)) | (v & (FLAG_3 | FLAG_5)) | FLAG_N | half | ovf | c;
    }
    and8(v) {
      this.a &= v;
      this.f = SZP_TABLE[this.a] | FLAG_H;
    }
    xor8(v) {
      this.a ^= v;
      this.f = SZP_TABLE[this.a];
    }
    or8(v) {
      this.a |= v;
      this.f = SZP_TABLE[this.a];
    }
    inc8(v) {
      const res = (v + 1) & 0xFF;
      const half = (v & 0x0F) === 0x0F ? FLAG_H : 0;
      const ovf = v === 0x7F ? FLAG_PV : 0;
      this.f = (this.f & FLAG_C) | SZ_TABLE[res] | half | ovf;
      return res;
    }
    dec8(v) {
      const res = (v - 1) & 0xFF;
      const half = (v & 0x0F) === 0x00 ? FLAG_H : 0;
      const ovf = v === 0x80 ? FLAG_PV : 0;
      this.f = (this.f & FLAG_C) | SZ_TABLE[res] | FLAG_N | half | ovf;
      return res;
    }
    aluOp(op, v) {
      switch (op) {
        case 0: this.add8(v, 0); break;
        case 1: this.add8(v, this.f & FLAG_C); break;
        case 2: this.sub8(v, 0); break;
        case 3: this.sub8(v, this.f & FLAG_C); break;
        case 4: this.and8(v); break;
        case 5: this.xor8(v); break;
        case 6: this.or8(v); break;
        case 7: this.cp8(v); break;
      }
    }

    add16(a, b) {
      const sum = a + b;
      const res = sum & 0xFFFF;
      const half = ((a & 0x0FFF) + (b & 0x0FFF)) > 0x0FFF ? FLAG_H : 0;
      const c = sum > 0xFFFF ? FLAG_C : 0;
      this.f = (this.f & (FLAG_S | FLAG_Z | FLAG_PV)) | ((res >> 8) & (FLAG_3 | FLAG_5)) | half | c;
      return res;
    }
    adc16(a, b) {
      const cy = this.f & FLAG_C;
      const sum = a + b + cy;
      const res = sum & 0xFFFF;
      const half = ((a & 0x0FFF) + (b & 0x0FFF) + cy) > 0x0FFF ? FLAG_H : 0;
      const ovf = ((~(a ^ b) & (a ^ res)) & 0x8000) ? FLAG_PV : 0;
      const c = sum > 0xFFFF ? FLAG_C : 0;
      const s = (res & 0x8000) ? FLAG_S : 0;
      const z = res === 0 ? FLAG_Z : 0;
      this.f = s | z | ((res >> 8) & (FLAG_3 | FLAG_5)) | half | ovf | c;
      return res;
    }
    sbc16(a, b) {
      const cy = this.f & FLAG_C;
      const diff = a - b - cy;
      const res = diff & 0xFFFF;
      const half = ((a & 0x0FFF) - (b & 0x0FFF) - cy) < 0 ? FLAG_H : 0;
      const ovf = (((a ^ b) & (a ^ res)) & 0x8000) ? FLAG_PV : 0;
      const c = diff < 0 ? FLAG_C : 0;
      const s = (res & 0x8000) ? FLAG_S : 0;
      const z = res === 0 ? FLAG_Z : 0;
      this.f = s | z | ((res >> 8) & (FLAG_3 | FLAG_5)) | FLAG_N | half | ovf | c;
      return res;
    }

    daa() {
      let a = this.a;
      let corr = 0;
      let c = this.f & FLAG_C;
      const h = this.f & FLAG_H;
      const n = this.f & FLAG_N;
      if (h || (a & 0x0F) > 9) corr |= 0x06;
      if (c || a > 0x99) { corr |= 0x60; c = FLAG_C; }
      let res;
      let newH;
      if (n) {
        newH = (h && (a & 0x0F) < 6) ? FLAG_H : 0;
        res = (a - corr) & 0xFF;
      } else {
        newH = ((a & 0x0F) > 9) ? FLAG_H : 0;
        res = (a + corr) & 0xFF;
      }
      this.a = res;
      this.f = SZP_TABLE[res] | n | newH | c;
    }

    // Shift/rotate for CB
    rotShift(op, v) {
      let res, c;
      switch (op) {
        case 0: // RLC
          c = (v >> 7) & 1;
          res = ((v << 1) | c) & 0xFF;
          break;
        case 1: // RRC
          c = v & 1;
          res = ((v >> 1) | (c << 7)) & 0xFF;
          break;
        case 2: // RL
          c = (v >> 7) & 1;
          res = ((v << 1) | (this.f & FLAG_C)) & 0xFF;
          break;
        case 3: // RR
          c = v & 1;
          res = ((v >> 1) | ((this.f & FLAG_C) << 7)) & 0xFF;
          break;
        case 4: // SLA
          c = (v >> 7) & 1;
          res = (v << 1) & 0xFF;
          break;
        case 5: // SRA
          c = v & 1;
          res = ((v >> 1) | (v & 0x80)) & 0xFF;
          break;
        case 6: // SLL (undocumented)
          c = (v >> 7) & 1;
          res = ((v << 1) | 1) & 0xFF;
          break;
        case 7: // SRL
          c = v & 1;
          res = (v >> 1) & 0xFF;
          break;
      }
      this.f = SZP_TABLE[res] | (c ? FLAG_C : 0);
      return res;
    }

    triggerNMI() {
      this.nmiPending = true;
    }

    step() {
      // Handle NMI
      if (this.nmiPending) {
        this.nmiPending = false;
        this.halted = false;
        this.iff2 = this.iff1;
        this.iff1 = false;
        this.incR();
        this.push(this.pc);
        this.pc = 0x0066;
        return 11;
      }

      // Handle maskable IRQ
      if (this.irqLine && this.iff1 && !this.eiDelay) {
        this.halted = false;
        this.iff1 = false;
        this.iff2 = false;
        this.incR();
        if (this.im === 2) {
          this.push(this.pc);
          const vec = (this.i << 8) | 0xFF;
          this.pc = this.rd16(vec);
          return 19;
        } else {
          // IM 0 / IM 1 -> RST 38h on SMS
          this.push(this.pc);
          this.pc = 0x0038;
          return 13;
        }
      }

      this.eiDelay = false;

      if (this.halted) {
        this.incR();
        return 4;
      }

      this.incR();
      const op = this.fetch();
      return this.execMain(op);
    }

    execMain(op) {
      const x = op >> 6;
      const y = (op >> 3) & 7;
      const z = op & 7;
      const p = y >> 1;
      const q = y & 1;

      if (x === 0) {
        switch (z) {
          case 0:
            switch (y) {
              case 0: return 4; // NOP
              case 1: { // EX AF, AF'
                let t = this.a; this.a = this.a_; this.a_ = t;
                t = this.f; this.f = this.f_; this.f_ = t;
                return 4;
              }
              case 2: { // DJNZ d
                const d = this.fetchSigned();
                this.b = (this.b - 1) & 0xFF;
                if (this.b !== 0) {
                  this.pc = (this.pc + d) & 0xFFFF;
                  return 13;
                }
                return 8;
              }
              case 3: { // JR d
                const d = this.fetchSigned();
                this.pc = (this.pc + d) & 0xFFFF;
                return 12;
              }
              default: { // JR cc, d
                const d = this.fetchSigned();
                if (this.checkCond(y - 4)) {
                  this.pc = (this.pc + d) & 0xFFFF;
                  return 12;
                }
                return 7;
              }
            }
          case 1:
            if (q === 0) { // LD rp, nn
              this.setRP(p, this.fetch16());
              return 10;
            } else { // ADD HL, rp
              this.setHL(this.add16(this.getHL(), this.getRP(p)));
              return 11;
            }
          case 2:
            if (q === 0) {
              switch (p) {
                case 0: this.wr(this.getBC(), this.a); return 7;
                case 1: this.wr(this.getDE(), this.a); return 7;
                case 2: this.wr16(this.fetch16(), this.getHL()); return 16;
                case 3: this.wr(this.fetch16(), this.a); return 13;
              }
            } else {
              switch (p) {
                case 0: this.a = this.rd(this.getBC()); return 7;
                case 1: this.a = this.rd(this.getDE()); return 7;
                case 2: this.setHL(this.rd16(this.fetch16())); return 16;
                case 3: this.a = this.rd(this.fetch16()); return 13;
              }
            }
            break;
          case 3:
            if (q === 0) {
              this.setRP(p, (this.getRP(p) + 1) & 0xFFFF);
            } else {
              this.setRP(p, (this.getRP(p) - 1) & 0xFFFF);
            }
            return 6;
          case 4: { // INC r
            const v = this.inc8(this.getReg8(y));
            this.setReg8(y, v);
            return y === 6 ? 11 : 4;
          }
          case 5: { // DEC r
            const v = this.dec8(this.getReg8(y));
            this.setReg8(y, v);
            return y === 6 ? 11 : 4;
          }
          case 6: { // LD r, n
            this.setReg8(y, this.fetch());
            return y === 6 ? 10 : 7;
          }
          case 7:
            switch (y) {
              case 0: { // RLCA
                const c = (this.a >> 7) & 1;
                this.a = ((this.a << 1) | c) & 0xFF;
                this.f = (this.f & (FLAG_S | FLAG_Z | FLAG_PV)) | (this.a & (FLAG_3 | FLAG_5)) | c;
                return 4;
              }
              case 1: { // RRCA
                const c = this.a & 1;
                this.a = ((this.a >> 1) | (c << 7)) & 0xFF;
                this.f = (this.f & (FLAG_S | FLAG_Z | FLAG_PV)) | (this.a & (FLAG_3 | FLAG_5)) | c;
                return 4;
              }
              case 2: { // RLA
                const c = (this.a >> 7) & 1;
                this.a = ((this.a << 1) | (this.f & FLAG_C)) & 0xFF;
                this.f = (this.f & (FLAG_S | FLAG_Z | FLAG_PV)) | (this.a & (FLAG_3 | FLAG_5)) | c;
                return 4;
              }
              case 3: { // RRA
                const c = this.a & 1;
                this.a = ((this.a >> 1) | ((this.f & FLAG_C) << 7)) & 0xFF;
                this.f = (this.f & (FLAG_S | FLAG_Z | FLAG_PV)) | (this.a & (FLAG_3 | FLAG_5)) | c;
                return 4;
              }
              case 4: this.daa(); return 4;
              case 5: // CPL
                this.a = (~this.a) & 0xFF;
                this.f = (this.f & (FLAG_S | FLAG_Z | FLAG_PV | FLAG_C)) | (this.a & (FLAG_3 | FLAG_5)) | FLAG_H | FLAG_N;
                return 4;
              case 6: // SCF
                this.f = (this.f & (FLAG_S | FLAG_Z | FLAG_PV)) | (this.a & (FLAG_3 | FLAG_5)) | FLAG_C;
                return 4;
              case 7: { // CCF
                const oldC = this.f & FLAG_C;
                this.f = (this.f & (FLAG_S | FLAG_Z | FLAG_PV)) | (this.a & (FLAG_3 | FLAG_5)) | (oldC ? FLAG_H : FLAG_C);
                return 4;
              }
            }
        }
      } else if (x === 1) {
        if (y === 6 && z === 6) { // HALT
          this.halted = true;
          return 4;
        }
        this.setReg8(y, this.getReg8(z));
        return (y === 6 || z === 6) ? 7 : 4;
      } else if (x === 2) {
        this.aluOp(y, this.getReg8(z));
        return z === 6 ? 7 : 4;
      } else { // x === 3
        switch (z) {
          case 0: // RET cc
            if (this.checkCond(y)) {
              this.pc = this.pop();
              return 11;
            }
            return 5;
          case 1:
            if (q === 0) { // POP rp2
              this.setRP2(p, this.pop());
              return 10;
            } else {
              switch (p) {
                case 0: this.pc = this.pop(); return 10; // RET
                case 1: { // EXX
                  let t;
                  t = this.b; this.b = this.b_; this.b_ = t;
                  t = this.c; this.c = this.c_; this.c_ = t;
                  t = this.d; this.d = this.d_; this.d_ = t;
                  t = this.e; this.e = this.e_; this.e_ = t;
                  t = this.h; this.h = this.h_; this.h_ = t;
                  t = this.l; this.l = this.l_; this.l_ = t;
                  return 4;
                }
                case 2: this.pc = this.getHL(); return 4; // JP (HL)
                case 3: this.sp = this.getHL(); return 6; // LD SP, HL
              }
            }
            break;
          case 2: { // JP cc, nn
            const nn = this.fetch16();
            if (this.checkCond(y)) this.pc = nn;
            return 10;
          }
          case 3:
            switch (y) {
              case 0: this.pc = this.fetch16(); return 10; // JP nn
              case 1: return this.execCB();
              case 2: this.bus.out(this.fetch(), this.a); return 11; // OUT (n), A
              case 3: this.a = this.bus.in(this.fetch()) & 0xFF; return 11; // IN A, (n)
              case 4: { // EX (SP), HL
                const v = this.rd16(this.sp);
                this.wr16(this.sp, this.getHL());
                this.setHL(v);
                return 19;
              }
              case 5: { // EX DE, HL
                const td = this.d, te = this.e;
                this.d = this.h; this.e = this.l;
                this.h = td; this.l = te;
                return 4;
              }
              case 6: this.iff1 = false; this.iff2 = false; return 4; // DI
              case 7: this.iff1 = true; this.iff2 = true; this.eiDelay = true; return 4; // EI
            }
            break;
          case 4: { // CALL cc, nn
            const nn = this.fetch16();
            if (this.checkCond(y)) {
              this.push(this.pc);
              this.pc = nn;
              return 17;
            }
            return 10;
          }
          case 5:
            if (q === 0) { // PUSH rp2
              this.push(this.getRP2(p));
              return 11;
            } else {
              switch (p) {
                case 0: { // CALL nn
                  const nn = this.fetch16();
                  this.push(this.pc);
                  this.pc = nn;
                  return 17;
                }
                case 1: return this.execIndex(true);  // DD (IX)
                case 2: return this.execED();         // ED
                case 3: return this.execIndex(false); // FD (IY)
              }
            }
            break;
          case 6: // ALU A, n
            this.aluOp(y, this.fetch());
            return 7;
          case 7: // RST y*8
            this.push(this.pc);
            this.pc = y << 3;
            return 11;
        }
      }
      return 4;
    }

    execCB() {
      this.incR();
      const op = this.fetch();
      const x = op >> 6;
      const y = (op >> 3) & 7;
      const z = op & 7;
      const v = this.getReg8(z);

      if (x === 0) {
        this.setReg8(z, this.rotShift(y, v));
        return z === 6 ? 15 : 8;
      } else if (x === 1) { // BIT y, r
        const res = v & (1 << y);
        this.f = (this.f & FLAG_C) | FLAG_H | (res === 0 ? (FLAG_Z | FLAG_PV) : 0) | (res & FLAG_S) | (v & (FLAG_3 | FLAG_5));
        return z === 6 ? 12 : 8;
      } else if (x === 2) { // RES y, r
        this.setReg8(z, v & ~(1 << y));
        return z === 6 ? 15 : 8;
      } else { // SET y, r
        this.setReg8(z, v | (1 << y));
        return z === 6 ? 15 : 8;
      }
    }

    execED() {
      this.incR();
      const op = this.fetch();
      const x = op >> 6;
      const y = (op >> 3) & 7;
      const z = op & 7;
      const p = y >> 1;
      const q = y & 1;

      if (x === 1) {
        switch (z) {
          case 0: { // IN r, (C)
            const v = this.bus.in(this.c) & 0xFF;
            if (y !== 6) this.setReg8(y, v);
            this.f = (this.f & FLAG_C) | SZP_TABLE[v];
            return 12;
          }
          case 1: { // OUT (C), r
            const v = y === 6 ? 0 : this.getReg8(y);
            this.bus.out(this.c, v);
            return 12;
          }
          case 2:
            if (q === 0) this.setHL(this.sbc16(this.getHL(), this.getRP(p)));
            else this.setHL(this.adc16(this.getHL(), this.getRP(p)));
            return 15;
          case 3:
            if (q === 0) this.wr16(this.fetch16(), this.getRP(p));
            else this.setRP(p, this.rd16(this.fetch16()));
            return 20;
          case 4: { // NEG
            const a = this.a;
            this.a = 0;
            this.sub8(a, 0);
            return 8;
          }
          case 5: // RETN / RETI
            this.iff1 = this.iff2;
            this.pc = this.pop();
            return 14;
          case 6: // IM
            this.im = (y === 0 || y === 4) ? 0 : (y === 2 || y === 6) ? 1 : 2;
            return 8;
          case 7:
            switch (y) {
              case 0: this.i = this.a; return 9;
              case 1: this.r = this.a; return 9;
              case 2: // LD A, I
                this.a = this.i;
                this.f = (this.f & FLAG_C) | SZ_TABLE[this.a] | (this.iff2 ? FLAG_PV : 0);
                return 9;
              case 3: // LD A, R
                this.a = this.r;
                this.f = (this.f & FLAG_C) | SZ_TABLE[this.a] | (this.iff2 ? FLAG_PV : 0);
                return 9;
              case 4: { // RRD
                const hl = this.getHL();
                const m = this.rd(hl);
                this.wr(hl, ((this.a & 0x0F) << 4) | (m >> 4));
                this.a = (this.a & 0xF0) | (m & 0x0F);
                this.f = (this.f & FLAG_C) | SZP_TABLE[this.a];
                return 18;
              }
              case 5: { // RLD
                const hl = this.getHL();
                const m = this.rd(hl);
                this.wr(hl, ((m & 0x0F) << 4) | (this.a & 0x0F));
                this.a = (this.a & 0xF0) | (m >> 4);
                this.f = (this.f & FLAG_C) | SZP_TABLE[this.a];
                return 18;
              }
              default: return 8; // NOP
            }
        }
      } else if (x === 2 && z <= 3 && y >= 4) {
        const dir = (y & 1) === 0 ? 1 : -1;
        const rep = y >= 6;
        switch (z) {
          case 0: { // LDI / LDD / LDIR / LDDR
            const hl = this.getHL();
            const de = this.getDE();
            const v = this.rd(hl);
            this.wr(de, v);
            this.setHL((hl + dir) & 0xFFFF);
            this.setDE((de + dir) & 0xFFFF);
            const bc = (this.getBC() - 1) & 0xFFFF;
            this.setBC(bc);
            const n = (v + this.a) & 0xFF;
            this.f = (this.f & (FLAG_S | FLAG_Z | FLAG_C)) | (n & FLAG_3) | ((n & 0x02) ? FLAG_5 : 0) | (bc !== 0 ? FLAG_PV : 0);
            if (rep && bc !== 0) {
              this.pc = (this.pc - 2) & 0xFFFF;
              return 21;
            }
            return 16;
          }
          case 1: { // CPI / CPD / CPIR / CPDR
            const hl = this.getHL();
            const v = this.rd(hl);
            this.setHL((hl + dir) & 0xFFFF);
            const bc = (this.getBC() - 1) & 0xFFFF;
            this.setBC(bc);
            const res = (this.a - v) & 0xFF;
            const half = ((this.a & 0x0F) - (v & 0x0F)) < 0 ? FLAG_H : 0;
            const n = (res - (half ? 1 : 0)) & 0xFF;
            this.f = (this.f & FLAG_C) | (res & FLAG_S) | (res === 0 ? FLAG_Z : 0) | half | FLAG_N | (bc !== 0 ? FLAG_PV : 0) | (n & FLAG_3) | ((n & 0x02) ? FLAG_5 : 0);
            if (rep && bc !== 0 && res !== 0) {
              this.pc = (this.pc - 2) & 0xFFFF;
              return 21;
            }
            return 16;
          }
          case 2: { // INI / IND / INIR / INDR
            const v = this.bus.in(this.c) & 0xFF;
            const hl = this.getHL();
            this.wr(hl, v);
            this.setHL((hl + dir) & 0xFFFF);
            this.b = (this.b - 1) & 0xFF;
            this.f = SZ_TABLE[this.b] | (v & 0x80 ? FLAG_N : 0);
            if (rep && this.b !== 0) {
              this.pc = (this.pc - 2) & 0xFFFF;
              return 21;
            }
            return 16;
          }
          case 3: { // OUTI / OUTD / OTIR / OTDR
            const hl = this.getHL();
            const v = this.rd(hl);
            this.b = (this.b - 1) & 0xFF;
            this.bus.out(this.c, v);
            this.setHL((hl + dir) & 0xFFFF);
            this.f = SZ_TABLE[this.b] | (v & 0x80 ? FLAG_N : 0);
            if (rep && this.b !== 0) {
              this.pc = (this.pc - 2) & 0xFFFF;
              return 21;
            }
            return 16;
          }
        }
      }
      return 8;
    }

    execIndex(isIX) {
      this.incR();
      const op = this.fetch();
      const getIdx = () => isIX ? this.ix : this.iy;
      const setIdx = (v) => { if (isIX) this.ix = v & 0xFFFF; else this.iy = v & 0xFFFF; };
      const getHi = () => (getIdx() >> 8) & 0xFF;
      const getLo = () => getIdx() & 0xFF;
      const setHi = (v) => setIdx(((v & 0xFF) << 8) | getLo());
      const setLo = (v) => setIdx((getHi() << 8) | (v & 0xFF));

      if (op === 0xCB) {
        const d = this.fetchSigned();
        const addr = (getIdx() + d) & 0xFFFF;
        const cbop = this.fetch();
        const x = cbop >> 6;
        const y = (cbop >> 3) & 7;
        const z = cbop & 7;
        const v = this.rd(addr);
        if (x === 0) {
          const res = this.rotShift(y, v);
          this.wr(addr, res);
          if (z !== 6) this.setReg8(z, res);
          return 23;
        } else if (x === 1) {
          const res = v & (1 << y);
          this.f = (this.f & FLAG_C) | FLAG_H | (res === 0 ? (FLAG_Z | FLAG_PV) : 0) | (res & FLAG_S) | ((addr >> 8) & (FLAG_3 | FLAG_5));
          return 20;
        } else if (x === 2) {
          const res = v & ~(1 << y);
          this.wr(addr, res);
          if (z !== 6) this.setReg8(z, res);
          return 23;
        } else {
          const res = v | (1 << y);
          this.wr(addr, res);
          if (z !== 6) this.setReg8(z, res);
          return 23;
        }
      }

      // Chained prefix
      if (op === 0xDD) return 4 + this.execIndex(true);
      if (op === 0xFD) return 4 + this.execIndex(false);
      if (op === 0xED) return 4 + this.execED();

      switch (op) {
        case 0x09: setIdx(this.add16(getIdx(), this.getBC())); return 15;
        case 0x19: setIdx(this.add16(getIdx(), this.getDE())); return 15;
        case 0x29: setIdx(this.add16(getIdx(), getIdx())); return 15;
        case 0x39: setIdx(this.add16(getIdx(), this.sp)); return 15;
        case 0x21: setIdx(this.fetch16()); return 14;
        case 0x22: this.wr16(this.fetch16(), getIdx()); return 20;
        case 0x23: setIdx(getIdx() + 1); return 10;
        case 0x24: setHi(this.inc8(getHi())); return 8;
        case 0x25: setHi(this.dec8(getHi())); return 8;
        case 0x26: setHi(this.fetch()); return 11;
        case 0x2A: setIdx(this.rd16(this.fetch16())); return 20;
        case 0x2B: setIdx(getIdx() - 1); return 10;
        case 0x2C: setLo(this.inc8(getLo())); return 8;
        case 0x2D: setLo(this.dec8(getLo())); return 8;
        case 0x2E: setLo(this.fetch()); return 11;
        case 0x34: {
          const addr = (getIdx() + this.fetchSigned()) & 0xFFFF;
          this.wr(addr, this.inc8(this.rd(addr)));
          return 23;
        }
        case 0x35: {
          const addr = (getIdx() + this.fetchSigned()) & 0xFFFF;
          this.wr(addr, this.dec8(this.rd(addr)));
          return 23;
        }
        case 0x36: {
          const addr = (getIdx() + this.fetchSigned()) & 0xFFFF;
          this.wr(addr, this.fetch());
          return 19;
        }
        case 0xE1: setIdx(this.pop()); return 14;
        case 0xE3: {
          const v = this.rd16(this.sp);
          this.wr16(this.sp, getIdx());
          setIdx(v);
          return 23;
        }
        case 0xE5: this.push(getIdx()); return 15;
        case 0xE9: this.pc = getIdx(); return 8;
        case 0xF9: this.sp = getIdx(); return 10;
      }

      const x = op >> 6;
      const y = (op >> 3) & 7;
      const z = op & 7;

      // Indexed LD r, (IX+d) / LD (IX+d), r / undocumented IXH/IXL
      if (x === 1 && !(y === 6 && z === 6)) {
        if (y === 6) {
          const addr = (getIdx() + this.fetchSigned()) & 0xFFFF;
          this.wr(addr, this.getReg8(z));
          return 19;
        }
        if (z === 6) {
          const addr = (getIdx() + this.fetchSigned()) & 0xFFFF;
          this.setReg8(y, this.rd(addr));
          return 19;
        }
        if (y === 4 || y === 5 || z === 4 || z === 5) {
          const val = z === 4 ? getHi() : z === 5 ? getLo() : this.getReg8(z);
          if (y === 4) setHi(val);
          else if (y === 5) setLo(val);
          else this.setReg8(y, val);
          return 8;
        }
      }

      // Indexed ALU A, (IX+d) / IXH / IXL
      if (x === 2) {
        if (z === 6) {
          const addr = (getIdx() + this.fetchSigned()) & 0xFFFF;
          this.aluOp(y, this.rd(addr));
          return 19;
        }
        if (z === 4) { this.aluOp(y, getHi()); return 8; }
        if (z === 5) { this.aluOp(y, getLo()); return 8; }
      }

      // Fallback: execute as unprefixed instruction (+4 T-states for prefix)
      return 4 + this.execMain(op);
    }
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = Z80;
  } else {
    root.SMS = root.SMS || {};
    root.SMS.Z80 = Z80;
  }
})(typeof globalThis !== 'undefined' ? globalThis : window);
