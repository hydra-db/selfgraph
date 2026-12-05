using Shop.Syntax;
using static Shop.Renderers.Html.Links;

namespace Shop.Renderers.Html
{
    public class HtmlRenderer : TextRendererBase<HtmlRenderer>
    {
        public int Render(Document document)
        {
            if (document != null)
            {
#if NET
                Write("net");
            }
#else
                Write("other");
            }
#endif
            document.SetData("a", "b");
            Escape("x");
            return document.CountLinks();
        }
    }
}
