def helper():
    return 1


class Shape:
    def area(self):
        return 0


class Square(Shape):
    def area(self):
        return 1

    def side(self):
        return 1


class Plain(Shape):
    area = helper
