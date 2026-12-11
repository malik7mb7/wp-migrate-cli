<?php
// Test helper: makes random serialized values with PHP's own serialize(), twice.
// The second time every string value is passed through str_replace first. That is the answer the
// JavaScript rewriter must reproduce byte for byte. Nothing is ever unserialized here.

class Plain
{
    public $a;
    protected $b;
    private $c;

    public function __construct($a, $b, $c)
    {
        $this->a = $a;
        $this->b = $b;
        $this->c = $c;
    }
}

const OLD = 'http://old.test';
const NEW_URL = 'https://a-much-longer-name.example';

function text(callable $change): string
{
    $pieces = [OLD, OLD . '/صفحة', 'قهوة ☕', '😀', '"', "'", '\\', ';', '}', 's:3:', "\n", "\0", ' ', 'x', ''];
    $out = '';
    for ($i = mt_rand(0, 4); $i > 0; $i--) {
        $out .= $pieces[mt_rand(0, count($pieces) - 1)] . ' ';
    }
    return $change($out);
}

function value(callable $change, int $depth)
{
    switch (mt_rand(0, $depth > 3 ? 4 : 8)) {
        case 0: return mt_rand(-1000, 1000);
        case 1: return mt_rand(0, 1) === 1;
        case 2: return null;
        case 3: return mt_rand(0, 100) / 7;
        case 4: return text($change);
        case 5:
        case 6:
            $out = [];
            for ($i = mt_rand(0, 4); $i > 0; $i--) {
                $out[mt_rand(0, 1) ? $i : "k$i"] = value($change, $depth + 1);
            }
            return $out;
        case 7: return new Plain(value($change, $depth + 1), text($change), value($change, $depth + 1));
        default: return serialize([value($change, $depth + 1), text($change)]);
    }
}

$cases = [];
for ($seed = 1; $seed <= (int) ($argv[1] ?? 500); $seed++) {
    mt_srand($seed);
    $before = serialize([value(fn ($s) => $s, 0), text(fn ($s) => $s)]);
    mt_srand($seed);
    $replace = fn ($s) => str_replace(OLD, NEW_URL, $s);
    $after = serialize([value($replace, 0), text($replace)]);
    $cases[] = [base64_encode($before), base64_encode($after)];
}
echo json_encode(['old' => OLD, 'new' => NEW_URL, 'cases' => $cases]);
