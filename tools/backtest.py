#!/usr/bin/env python3
"""Local bars-replay/v1 simulator: feeds dev bars to main.ts over the real line
protocol, fills at next open with 10bps fee, 5bps slippage and constant-product
impact from o_depth, flattens at final close. Approximation of the house harness."""
import gzip, json, math, os, subprocess, sys

KIT = os.environ.get("MAKEFUN_KIT", os.path.expanduser("~/workspace/makefun-small22/solana-kit/u-tidy-panda-57-1115-free-solana-e325f39e-kit"))
REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SYMS = ["FARTCOIN","JITOSOL","POPCAT","RAY","SOL","WETH","WIF"]
man = json.load(open(f"{KIT}/dataset/manifest.json"))
META = {s["symbol"]: s for s in man["symbols"]}
BARS = {}
for s in SYMS:
    BARS[s] = [json.loads(l) for l in gzip.open(f"{KIT}/dataset/bars/{s}.ndjson.gz","rt")]

def price(sym, raw): return int(raw) / 10**META[sym]["price_scale"]

def run_window(start, length, synth=None, main=f"{REPO}/main.ts"):
    # bars[sym][i] dicts with o/h/l/c floats, depths list (USDC)
    data = {}
    for s in SYMS:
        if synth:
            data[s] = synth(s, length)
        else:
            data[s] = [{"o":price(s,b["o"]),"h":price(s,b["h"]),"l":price(s,b["l"]),"c":price(s,b["c"]),
                        "o_depth":[int(d)/1e6 for d in b["o_depth"]],
                        "c_depth":[int(d)/1e6 for d in b["c_depth"]]} for b in BARS[s][start:start+length]]
    n = length
    hello = {"type":"hello","protocol":"agent-fun/bars-replay/v1","seed":"1",
      "symbols":[{"symbol":s,"mint":META[s]["mint"],"price_scale":META[s]["price_scale"],"qty_scale":META[s]["qty_scale"]} for s in SYMS],
      "capital":{"quote":"USDC","quote_scale":6,"quote_units":"10000000000"},
      "bar_interval":"1h","first_close_ms":0,
      "caps":{"max_open_positions":10,"max_orders_per_bar":16,"max_weight_bps":2500,"shorts":False,"leverage":False},
      "fees":{"fee_bps":10,"slippage_bps":5,"min_notional_quote_units":"1000000"},"latency_bars":1}
    proc = subprocess.Popen(["node", main], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
    def send(obj):
        proc.stdin.write(json.dumps(obj)+"\n"); proc.stdin.flush()
    send(hello)
    cash = 10000.0; pos = {}  # sym -> qty (units)
    pending = []  # orders decided prev bar, fill at this bar open
    fills_log = []; trades = 0; equity_curve = []
    def equity(i):
        return cash + sum(q*data[s][i]["c"] for s,q in pos.items())
    def account(i):
        return {"cash_quote_units":str(int(cash*1e6)),
                "positions":[{"symbol":s,"qty":str(int(q*10**META[s]["qty_scale"])),
                              "cost_quote_units":"0"} for s,q in pos.items() if q>0],
                "equity_quote_units":str(int(equity(i)*1e6))}
    for i in range(n):
        fills = []
        for o in pending:
            s = o["symbol"]; bar = data[s][i]; op = bar["o"]
            if o["side"]=="buy":
                spend = int(o["notional_quote_units"])/1e6
                if spend > cash + 1e-9 or spend < 1:
                    fills.append({**o,"status":"rejected","reason":"insufficient_cash","decided_bar":i-1,"fill_bar":i,"price":"0","qty":"0","notional_quote_units":"0","fee_quote_units":"0"}); continue
                fee = spend*0.001; net = spend-fee
                M = 1 + sum(net/d for d in bar["o_depth"])
                px = op*1.0005*M
                if px > data[s][i-1]["c"]*(1+o["max_slippage_bps"]/1e4):
                    fills.append({**o,"status":"rejected","reason":"max_slippage","decided_bar":i-1,"fill_bar":i,"price":"0","qty":"0","notional_quote_units":"0","fee_quote_units":"0"}); continue
                qty = net/px; cash -= spend; pos[s] = pos.get(s,0)+qty; trades += 1
                fills.append({**o,"status":"filled","reason":None,"decided_bar":i-1,"fill_bar":i,
                              "price":str(int(px*10**META[s]["price_scale"])),"qty":str(int(qty*10**META[s]["qty_scale"])),
                              "notional_quote_units":str(int(spend*1e6)),"fee_quote_units":str(int(fee*1e6))})
            else:
                qty = min(int(o["qty"])/10**META[s]["qty_scale"], pos.get(s,0))
                if qty <= 0:
                    fills.append({**o,"status":"rejected","reason":"insufficient_position","decided_bar":i-1,"fill_bar":i,"price":"0","qty":"0","notional_quote_units":"0","fee_quote_units":"0"}); continue
                gross0 = qty*op
                M = 1 + sum(gross0/d for d in bar["o_depth"])
                px = op*0.9995/M
                if px < data[s][i-1]["c"]*(1-o["max_slippage_bps"]/1e4):
                    fills.append({**o,"status":"rejected","reason":"max_slippage","decided_bar":i-1,"fill_bar":i,"price":"0","qty":"0","notional_quote_units":"0","fee_quote_units":"0"}); continue
                gross = qty*px; fee = gross*0.001; cash += gross-fee; pos[s] -= qty; trades += 1
                if pos[s] < 1e-12: del pos[s]
                fills.append({**o,"status":"filled","reason":None,"decided_bar":i-1,"fill_bar":i,
                              "price":str(int(px*10**META[s]["price_scale"])),"qty":str(int(qty*10**META[s]["qty_scale"])),
                              "notional_quote_units":str(int(gross*1e6)),"fee_quote_units":str(int(fee*1e6))})
        pending = []
        bars = []
        for s in SYMS:
            b = data[s][i]; ps = META[s]["price_scale"]
            bars.append({"symbol":s,"t":i*3600000,"o":str(int(b["o"]*10**ps)),"h":str(int(b["h"]*10**ps)),
                         "l":str(int(b["l"]*10**ps)),"c":str(int(b["c"]*10**ps)),"v":None,
                         "o_depth":[str(int(d*1e6)) for d in b["o_depth"]],
                         "c_depth":[str(int(d*1e6)) for d in b["c_depth"]]})
        send({"type":"batch","seq":i,"t":i*3600000,"bars":bars,"fills":fills,"account":account(i)})
        equity_curve.append(equity(i))
        line = proc.stdout.readline()
        if not line: raise RuntimeError(f"bot died at bar {i}")
        reply = json.loads(line)
        assert reply["seq"] == i, reply
        if i < n-1: pending = reply["orders"]
        fills_log.extend(fills)
    # flatten at final close w/ impact+fee
    for s,q in list(pos.items()):
        b = data[s][n-1]; gross0 = q*b["c"]; M = 1+sum(gross0/d for d in b["c_depth"])
        gross = gross0/M; cash += gross*(1-0.001)
    send({"type":"done","seq":n,"reason":"end_of_data","account":account(n-1)})
    proc.stdin.close(); proc.wait(timeout=10)
    peak=10000.0; maxdd=0.0
    for e in equity_curve+[cash]:
        peak=max(peak,e); maxdd=max(maxdd,(peak-e)/peak)
    return {"pnl":cash-10000,"final":cash,"trades":trades,"maxdd":maxdd,
            "rejected":sum(1 for f in fills_log if f["status"]=="rejected")}

def buy_hold(start,length,synth=None):
    # equal slice of 7 at bar0 close decided, fill bar1 open; flatten final close
    cash=10000.0; slice_=min(cash/7, 0.25*cash); pos={}
    data={}
    for s in SYMS:
        if synth: data[s]=synth(s,length)
        else: data[s]=[{"o":price(s,b["o"]),"c":price(s,b["c"]),
                        "o_depth":[int(d)/1e6 for d in b["o_depth"]],
                        "c_depth":[int(d)/1e6 for d in b["c_depth"]]} for b in BARS[s][start:start+length]]
    for s in SYMS:
        net=slice_*0.999; M=1+sum(net/d for d in data[s][1]["o_depth"])
        pos[s]=net/(data[s][1]["o"]*1.0005*M); cash-=slice_
    eq=[cash+sum(pos[s]*data[s][i]["c"] for s in SYMS) for i in range(length)]
    for s in SYMS:
        g0=pos[s]*data[s][-1]["c"]; M=1+sum(g0/d for d in data[s][-1]["c_depth"]); cash+=g0/M*0.999
    peak=10000; dd=0
    for e in eq+[cash]: peak=max(peak,e); dd=max(dd,(peak-e)/peak)
    return {"pnl":cash-10000,"maxdd":dd,"trades":7}

def synth_flat(s,n):
    p0=price(s,BARS[s][0]["c"])
    return [{"o":p0,"h":p0,"l":p0,"c":p0,"o_depth":[3e6,9e6],"c_depth":[3e6,9e6]} for _ in range(n)]
def make_synth(drifts, vol=0.004):
    def f(s,n):
        p0=price(s,BARS[s][0]["c"]); d=drifts.get(s,0.0); out=[]; p=p0
        for i in range(n):
            o=p; c=p*(1+d+vol*math.sin(i*1.7+len(s)))
            out.append({"o":o,"h":max(o,c),"l":min(o,c),"c":c,"o_depth":[3e6,9e6],"c_depth":[3e6,9e6]}); p=c
        return out
    return f

if __name__=="__main__":
    main = sys.argv[1] if len(sys.argv)>1 else f"{REPO}/main.ts"
    print(f"{'window':<22}{'strat PnL':>11}{'trades':>7}{'maxDD':>8}{'rej':>5}{'B&H PnL':>11}{'B&H DD':>8}{'margin':>10}")
    wins=0; tot=0
    for start in [0,16,32,48,64]:
        r=run_window(start,72,main=main); b=buy_hold(start,72); tot+=1; wins+= r["pnl"]>b["pnl"]
        print(f"dev {start:>3}-{start+71:<14}{r['pnl']:>11.2f}{r['trades']:>7}{r['maxdd']*100:>7.2f}%{r['rejected']:>5}{b['pnl']:>11.2f}{b['maxdd']*100:>7.2f}%{r['pnl']-b['pnl']:>10.2f}")
    r=run_window(0,136,main=main); b=buy_hold(0,136)
    print(f"{'dev full 136':<22}{r['pnl']:>11.2f}{r['trades']:>7}{r['maxdd']*100:>7.2f}%{r['rejected']:>5}{b['pnl']:>11.2f}{b['maxdd']*100:>7.2f}%{r['pnl']-b['pnl']:>10.2f}")
    synths=[("flat",synth_flat),
            ("rising dispersed",make_synth({"SOL":0.002,"WETH":0.0015,"JITOSOL":0.002,"RAY":0.004,"WIF":0.005,"POPCAT":-0.001,"FARTCOIN":0.003})),
            ("falling",make_synth({s:-0.003 for s in SYMS})),
            ("crash then recover",None)]
    for name,sy in synths:
        if sy is None:
            base=make_synth({s:0.0 for s in SYMS})
            def crash(s,n,base=base):
                rows=base(s,n); p=rows[0]["o"]
                for i,r in enumerate(rows):
                    f=1-0.25*math.exp(-((i-30)**2)/50) if i>=20 else 1
                    for k in "ohlc": r[k]*=f
                return rows
            sy=crash
        r=run_window(0,72,synth=sy,main=main); b=buy_hold(0,72,synth=sy)
        print(f"{'synth '+name:<22}{r['pnl']:>11.2f}{r['trades']:>7}{r['maxdd']*100:>7.2f}%{r['rejected']:>5}{b['pnl']:>11.2f}{b['maxdd']*100:>7.2f}%{r['pnl']-b['pnl']:>10.2f}")
    print(f"72h dev windows beating B&H: {wins}/{tot}")
