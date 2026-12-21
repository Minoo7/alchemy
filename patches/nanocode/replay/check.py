import collections
import json
import re
import statistics
import sys

groups = collections.defaultdict(list)
images = []
archives = collections.Counter()
with open(sys.argv[1]) as log:
    for line in log:
        if line.startswith("images ["):
            images.append(json.loads(line[7:]))
        if line.startswith("archive "):
            _, build, count = line.split()
            assert count == "8"
            archives[build] += 1
        match = re.match(r"(\w+)\s+64MiB\s+images\s+(\w+)\s+completed.*?heap ([\d.]+)/", line)
        if match:
            build, step, peak = match.groups()
            groups[build, step].append(float(peak))

builds = ["stock", "rust", "bounded", "both"]
assert len(images) == 5 * len(builds) * 8
assert list(map(len, images[:8])) == [0, 0, 1, 2, 3, 4, 4, 4]
assert len(set(images[5])) == 4 and images[5] == images[6] == images[7]
for start in range(0, len(images), 8):
    assert images[start:start+8] == images[:8], f"model inputs differ at request {start+1}"
for build in builds:
    assert archives[build] == 5, (build, archives)
    for step in ["open", "previews", "next", "cold"]:
        runs = groups[build, step]
        assert len(runs) == 5
        print(build, step, statistics.median(runs), "MiB", (min(runs), max(runs)))

for before, after in [("stock", "rust"), ("bounded", "both")]:
    assert statistics.median(groups[after, "cold"]) < statistics.median(groups[before, "cold"]), "no decrease on restart"
for before, after in [("stock", "bounded"), ("rust", "both")]:
    assert statistics.median(groups[after, "previews"]) < statistics.median(groups[before, "previews"]), "no decrease on report"
