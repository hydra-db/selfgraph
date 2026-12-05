<?php

namespace Shop\Tests;

use Shop\Formatter\LineFormatter;

class LineFormatterTest extends \Shop\Test\TestCase
{
    public function testFormat(): string
    {
        $formatter = new LineFormatter();
        $stamp = new \DateTimeImmutable();
        $short = substr('abc', 0, 1);
        return $formatter->format() . $this->getRecord();
    }
}
