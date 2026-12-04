# -*- coding: utf-8 -*-
"""从《调试编年史.html》重新生成 assets/chronicle.json。

用法：python tools/build-data.py
依赖：pip install beautifulsoup4
改完 HTML 后跑一次，然后控制台热重载 dfy-chronicle（或重启宿主）即可。
"""
import json, re, shutil, datetime
from pathlib import Path
from bs4 import BeautifulSoup

PLUGIN = Path(__file__).resolve().parent.parent
SRC = Path(r"D:\大肥鱼专用\记录\档案\调试编年史.html")
IMG = Path(r"D:\大肥鱼专用\记录\档案\调试编年史-长图.png")
DATA = PLUGIN / "assets" / "chronicle.json"
ASSET = PLUGIN / "assets" / "chronicle.png"
PLUGIN_JSON = PLUGIN / "plugin.json"

# 发布版脱敏：源档保留真实群号/账号，插件资产只放示例值
SANITIZE = {
    "2000000000": "2000000003",
    "1000000001": "1000000002",
    "示例用户": "示例用户",
}


def clean(s):
    s = re.sub(r"\s+", " ", s or "").strip()
    for k, v in SANITIZE.items():
        s = s.replace(k, v)
    return s


def txt(el):
    return clean(el.get_text(" ", strip=True)) if el else ""


def main():
    soup = BeautifulSoup(SRC.read_text(encoding="utf-8"), "html.parser")
    phases, incidents, numbers, evidence, rules, open_items = [], [], [], [], [], []
    deploy = {"route": [], "parts": [], "note": ""}

    for i, art in enumerate(soup.select("#timeline article.phase"), 1):
        when, card = art.select_one(".when"), art.select_one(".card")
        if not card:
            continue
        phases.append({
            "id": f"P{i}",
            "date": txt(when.select_one(".range")) if when else "",
            "ver": txt(when.select_one(".ver")) if when else "",
            "tag": txt(when.select_one(".tag")) if when else "",
            "title": txt(card.select_one("h3")),
            "lede": txt(card.select_one("p.lede")),
            "items": [txt(li) for li in card.select("ul li")],
            "metrics": [txt(m) for m in card.select(".metrics .metric")],
            "source": txt(card.select_one(".src")),
        })

    # 00 部署路线与组成
    for step in soup.select("#deploy .step"):
        deploy["route"].append({
            "sn": txt(step.select_one(".sn")),
            "title": txt(step.select_one("h4")),
            "text": txt(step.select_one("p")),
        })
    for part in soup.select("#deploy .part"):
        deploy["parts"].append({"title": txt(part.select_one("h4")), "text": txt(part.select_one("p"))})
    deploy["note"] = txt(soup.select_one("#deploy .deploy-note"))

    for i, tr in enumerate(soup.select("#incidents table tbody tr"), 1):
        tds = tr.find_all("td")
        if len(tds) < 4:
            continue
        name_el = tds[1]
        incidents.append({
            "id": f"I{i}", "time": txt(tds[0]),
            "name": txt(name_el.select_one(".name")) or txt(name_el),
            "flag": txt(name_el.select_one(".bad")),
            "cause": txt(tds[2]), "fix": txt(tds[3])
        })

    for i, row in enumerate(soup.select("#numbers .numrow"), 1):
        cells = [txt(x) for x in row.select(".k, .a, .b")]
        if len(cells) >= 3:
            numbers.append({"id": f"N{i}", "metric": cells[0], "before": cells[1], "after": cells[2]})

    for i, ev in enumerate(soup.select("#evidence .ev"), 1):
        h4 = ev.select_one("h4")
        title = txt(h4.contents[0]) if h4 and h4.contents else txt(h4)
        evidence.append({
            "id": f"E{i}", "title": title, "kind": txt(h4.select_one("span")) if h4 else "",
            "hint": txt(ev.select_one(".hint")),
            "items": [{"size": txt(li.select_one(".s")), "file": txt(li.select_one(".f")), "note": txt(li.select_one(".p"))} for li in ev.select("li")]
        })

    for i, rule in enumerate(soup.select("#rules .rule"), 1):
        rules.append({"id": f"R{i}", "text": txt(rule.select_one("p"))})

    for i, oi in enumerate(soup.select("#open .open-item"), 1):
        open_items.append({"id": f"O{i}", "what": txt(oi.select_one(".what")), "why": txt(oi.select_one(".why")), "status": txt(oi.select_one(".st"))})

    stats = [{"num": txt(s.select_one(".n")), "unit": txt(s.select_one(".u")), "label": txt(s.select_one(".l"))} for s in soup.select(".stats .stat")]

    meta = [txt(x) for x in soup.select(".meta span")]
    span = meta[0].replace("时间跨度", "").strip() if meta else "2026-10-27 → 2026-12-04"
    days = int(re.search(r"\d+", meta[1]).group()) if len(meta) > 1 and re.search(r"\d+", meta[1]) else 39
    extension_count = 18
    if len(meta) > 4:
        m = re.search(r"\d+", meta[4])
        if m:
            extension_count = int(m.group())

    plugin_version = ""
    try:
        plugin_version = json.loads(PLUGIN_JSON.read_text(encoding="utf-8")).get("version", "")
    except Exception:
        pass

    data = {
        "id": "dfy-chronicle",
        "version": plugin_version,
        "title": "本机调试编年史",
        "subtitle": txt(soup.select_one(".hero .sub")),
        "span": span,
        "days": days, "versions": 8, "incidentCount": len(incidents), "extensionCount": extension_count,
        "stats": stats,
        "deploy": deploy,
        "phases": phases, "incidents": incidents,
        "incidentNote": txt(soup.select_one("#incidents .tbl-note")),
        "numbers": numbers, "numberNote": txt(soup.select_one("#numbers .tbl-note")),
        "evidence": evidence,
        "gap": txt(soup.select_one("#evidence .tbl-note")),
        "rules": rules, "open": open_items,
        "sources": {
            "html": str(SRC), "image": str(IMG),
            "mainline": r"D:\大肥鱼专用\记录\01-主线-0.4到0.5.1.md",
            "plans": r"D:\大肥鱼专用\记录\02-方案与解析.md",
            "incidents": r"D:\大肥鱼专用\记录\03-事故与修复.md",
            "monthly": r"D:\大肥鱼专用\记录\台账与编年史\QQA-迭代历史-2026年11月.md",
            "latest": r"D:\大肥鱼专用\记录\排障\2026-11-26-OneBot未连接排障.md",
            "optimization": r"D:\大肥鱼专用\记录\QQAgent-优化记录.md",
            "cleanup": r"D:\大肥鱼专用\记录\整理日志-20261204.md",
        },
        "builtAt": datetime.datetime.now().isoformat(timespec="seconds")
    }

    DATA.parent.mkdir(parents=True, exist_ok=True)
    DATA.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    ASSET.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(IMG, ASSET)
    print(f"ok: {len(phases)} phases / {sum(len(p['items']) for p in phases)} items / {len(incidents)} incidents -> {DATA}")


if __name__ == "__main__":
    main()
