<?php

namespace Shop\Formatter;

use Shop\Utils;

class LineFormatter implements Renderable
{
    use RenderTrait;

    public function format(): string
    {
        return Utils::substr($this->render());
    }
}
