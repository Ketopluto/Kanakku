# SPDX-License-Identifier: MIT OR Apache-2.0
# Random string pairs for the collation differential test: ASCII, punctuation, Latin accents and ligatures,
# Greek, Cyrillic, CJK, combining marks, emoji, digits. Usage: gen_collate.py <count> <seed>
import random, sys
n, seed = int(sys.argv[1]), int(sys.argv[2])
rnd = random.Random(seed)
pools = [
    "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ",
    "0123456789", " -_'.,;:!?\"()[]{}@#$%^&*+=<>/\\|~`",
    "àáâãäåæçèéêëìíîïñòóôõöøœßùúûüýÿÀÁÂÃÄÅÆÇÈÉÊËÌÍÎÏÑÒÓÔÕÖØŒÙÚÛÜÝŸĀāĂăĄąĆćČčĎďĐđĒēĘęĚěĞğĪīİıŁłŃńŇňŌōŐőŘřŚśŠšŞşŤťŪūŮůŰűŹźŻżŽžþÞðÐ",
    "αβγδεζηθικλμνξοπρστυφχψωΑΒΓΔΕΖΗΘάέήίόύώ", "абвгдеёжзийклмнопрстуфхцчшщъыьэюяАБВГДЕЁЖ",
    "中文字符日本語漢字かなカナ한국어", "̧́̀̈​­‐–— ’“",
    "😀🎉👍🏽", "ﬁﬂ½²³µ°§¶•…€£¥©®™",
]
def word():
    k = rnd.randint(0, 6)
    return "".join(rnd.choice(rnd.choice(pools)) for _ in range(k))
for _ in range(n):
    a = word()
    r = rnd.random()
    if r < 0.3:
        b = a
        if b and rnd.random() < 0.8:
            i = rnd.randrange(len(b)); b = b[:i] + rnd.choice(rnd.choice(pools)) + b[i + 1:]
    elif r < 0.45:
        b = a.upper() if rnd.random() < 0.5 else a.lower()
    else:
        b = word()
    print(a.encode().hex(), b.encode().hex())
